// The scene worker: gives the page everything a scene is built from, each product from the bake cache
// when it holds it and baked otherwise, only for the scene being opened:
//
//   land    the eroded height field (this thread),
//   volume  the field sampled over the near box on this worker's GPU, redistanced here into the
//           collision volume the fluid and the props read,
//   near    the detailed meshes of the near box: the field sampled block by block on the GPU where the
//           volume says the surface passes, surface nets here, then each vertex's normal, sky visibility,
//           curvature and part baked on the GPU,
//   far     the land around it, meshed from the height field, its vertices baked the same way,
//   seeds   the fluid's starting particles.
//
// The page's window keeps drawing meanwhile; progress says what is being made and how far it is.

import { loadShader, readBuffer, type LoadedShader } from "skathi:gpu";
import geometryShader from "./shaders/geometry.slang";
import surfacesShader from "./shaders/surfaces.slang";
import { BakeCache } from "./bake-cache";
import { entryName, GENERATOR, PRODUCT } from "./bake-format";
import {
  fillParticles,
  fromHalf,
  toHalf,
  type BakeMessage,
  type BakeReply,
  type BakeRequest,
  type BakeResult,
  type MeshBytes,
} from "./bake-protocol";
import { buildHeightfield, placeRocks } from "./landscape";
import { HEIGHTFIELD, type Terrain } from "./spec";
import { recipeFields, SURFACE_SLOTS, SURFACES } from "./surfaces";
import { buildMips, chainTexels, mipLevels } from "../gfx/texture-mips";
import { redistance } from "../gfx/mesh/distance";
import { GrowableF32, GrowableU32 } from "../gfx/mesh/growable";
import { heightfieldMesh, seaMask, type Heightfield } from "../gfx/mesh/heightfield";
import { surfaceNets, type Int3 } from "../gfx/mesh/isosurface";
import { boundsOf, encodeMesh, interleave, type MeshChunk } from "../gfx/mesh/packed";
import type { Vec3 } from "../gfx/math";

declare const self: DedicatedWorkerGlobalScope<BakeMessage, BakeReply>;

/** Cells on a side of a sampling block, blocks on a side of a mesh chunk, blocks per GPU batch. */
const BLOCK = 32;
const CHUNK = 2;
const BATCH = 48;
const VERTEX_BATCH = 1 << 18;
const SLAB = 8;

const cache = new BakeCache();
let swept = false;

type Geometry = LoadedShader<typeof geometryShader>;

async function start() {
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) throw new Error("no GPU adapter in the scene worker");
  const device = await adapter.requestDevice({
    requiredLimits: {
      maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
      maxBufferSize: adapter.limits.maxBufferSize,
    },
  });
  const shader = loadShader(device, geometryShader);
  const pipeline = (entryPoint: "sampleField" | "bakeVertices") =>
    device.createComputePipelineAsync({ label: entryPoint, layout: shader.pipelineLayout, compute: { module: shader.module, entryPoint } });
  const surfaces = loadShader(device, surfacesShader);
  const surfacePipeline = (entryPoint: "bakeSurface" | "bakeTexels") =>
    device.createComputePipelineAsync({ label: entryPoint, layout: surfaces.pipelineLayout, compute: { module: surfaces.module, entryPoint } });
  const [sample, vertices, surface, texels] = await Promise.all([
    pipeline("sampleField"),
    pipeline("bakeVertices"),
    surfacePipeline("bakeSurface"),
    surfacePipeline("bakeTexels"),
  ]);
  return { device, shader, sample, vertices, surfaces, surface, texels };
}
let gpu: ReturnType<typeof start> | null = null;

const STORAGE = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;

/** The world's field on this worker's device: sampled at block nodes, and baked into vertex attributes. */
class FieldOnGpu {
  readonly #heights: GPUBuffer;
  readonly #rocks: GPUBuffer;
  readonly #info = geometryShader.structs.FieldInfo.writer();
  readonly #group: GPUBindGroup;
  readonly #spare: GPUBuffer[] = [];

  constructor(
    private readonly device: GPUDevice,
    private readonly shader: Geometry,
    private readonly pipelines: { sample: GPUComputePipeline; vertices: GPUComputePipeline },
    terrain: Terrain,
    heights: Float32Array,
    rocks: { data: Float32Array; count: number },
  ) {
    this.#heights = this.#buffer(heights);
    this.#rocks = this.#buffer(rocks.data.length > 0 ? rocks.data : new Float32Array(16));
    this.#info.setAll({
      heights: [0, 0, HEIGHTFIELD.extent, HEIGHTFIELD.size],
      world: [terrain.seaLevel, rocks.count, terrain.seed, 0.05],
    });
    this.#group = shader.bindGroup("field", { info: this.#info, heights: this.#heights, rocks: this.#rocks });
  }

  #buffer(data: Float32Array | Uint32Array | null, size = 0): GPUBuffer {
    const bytes = data ? data.byteLength : size;
    const b = this.device.createBuffer({ size: Math.max(64, Math.ceil(bytes / 16) * 16), usage: STORAGE });
    if (data) this.device.queue.writeBuffer(b, 0, data);
    this.#spare.push(b);
    return b;
  }

  #groups(sampling: GPUBindGroup | null, vertices: GPUBindGroup | null) {
    const dummy = () => this.#buffer(null, 64);
    return [
      this.#group,
      sampling ??
        this.shader.bindGroup("sampling", {
          job: geometryShader.structs.SampleJob.writer(),
          origins: dummy(),
          values: dummy(),
        }),
      vertices ??
        this.shader.bindGroup("vertices", {
          job: geometryShader.structs.VertexJob.writer(),
          coarse: dummy(),
          positions: dummy(),
          attributes: dummy(),
        }),
    ];
  }

  /** The field at the nodes of `origins.length / 4` blocks of `dims` nodes `cell` apart, block after block. */
  async sample(origins: Float32Array, dims: Int3, cell: number): Promise<Float32Array> {
    const blocks = origins.length / 4;
    const per = dims[0] * dims[1] * dims[2];
    const values = this.device.createBuffer({ size: blocks * per * 4, usage: STORAGE });
    const originBuffer = this.#buffer(origins);
    const job = geometryShader.structs.SampleJob.writer().setAll({ cell: [cell, 0, 0, 0], dims: [...dims, blocks] });
    job.upload(this.device);
    const sampling = this.shader.bindGroup("sampling", { job, origins: originBuffer, values });
    const encoder = this.device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(this.pipelines.sample);
    this.#groups(sampling, null).forEach((g, i) => pass.setBindGroup(i, g));
    pass.dispatchWorkgroups(Math.ceil(per / 64), blocks);
    pass.end();
    this.device.queue.submit([encoder.finish()]);
    const out = new Float32Array(await readBuffer(this.device, values));
    values.destroy();
    originBuffer.destroy();
    this.#spare.splice(this.#spare.indexOf(originBuffer), 1);
    return out;
  }

  /** Three attribute words per vertex (see `bakeVertices`). */
  async bakeVertices(
    positions: Float32Array,
    coarse: { buffer: GPUBuffer; origin: Vec3; cell: number; dims: Int3 },
    options: { gradientStep: number; reach: number; rays: number },
    progress: (f: number) => void,
  ): Promise<Uint32Array> {
    const count = positions.length / 3;
    const out = new Uint32Array(count * 3);
    for (let first = 0; first < count; first += VERTEX_BATCH) {
      const n = Math.min(VERTEX_BATCH, count - first);
      const padded = new Float32Array(n * 4);
      for (let i = 0; i < n; i++) padded.set(positions.subarray((first + i) * 3, (first + i) * 3 + 3), i * 4);
      const positionBuffer = this.device.createBuffer({ size: padded.byteLength, usage: STORAGE });
      this.device.queue.writeBuffer(positionBuffer, 0, padded);
      const attributes = this.device.createBuffer({ size: n * 16, usage: STORAGE });
      const job = geometryShader.structs.VertexJob.writer().setAll({
        coarseOrigin: [...coarse.origin, coarse.cell],
        coarseDims: [...coarse.dims, n],
        options: [options.gradientStep, options.reach, options.rays, first],
      });
      job.upload(this.device);
      const group = this.shader.bindGroup("vertices", {
        job,
        coarse: coarse.buffer,
        positions: positionBuffer,
        attributes,
      });
      const encoder = this.device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(this.pipelines.vertices);
      this.#groups(null, group).forEach((g, i) => pass.setBindGroup(i, g));
      pass.dispatchWorkgroups(Math.ceil(n / 64));
      pass.end();
      this.device.queue.submit([encoder.finish()]);
      const words = new Uint32Array(await readBuffer(this.device, attributes));
      for (let i = 0; i < n; i++) out.set(words.subarray(i * 4, i * 4 + 3), (first + i) * 3);
      positionBuffer.destroy();
      attributes.destroy();
      progress((first + n) / count);
    }
    return out;
  }

  upload(data: Float32Array): GPUBuffer {
    return this.#buffer(data);
  }

  destroy() {
    for (const b of this.#spare) b.destroy();
    this.#spare.length = 0;
  }
}

interface Volume {
  dims: Int3;
  /** World position of node (0, 0, 0), the first texel's centre. */
  origin: Vec3;
  cell: number;
  distances: Float32Array;
}

/** The field over the near box at `cell`, sampled in slabs of z and redistanced. */
async function sampleVolume(field: FieldOnGpu, t: Terrain, cell: number, progress: (f: number) => void): Promise<Volume> {
  const min = t.near.min;
  const dims = [0, 1, 2].map((a) => Math.ceil((t.near.max[a]! - min[a]!) / cell) + 1) as Int3;
  const slabs = Math.ceil(dims[2] / SLAB);
  const raw = new Float32Array(dims[0] * dims[1] * dims[2]);
  const per = dims[0] * dims[1] * SLAB;
  const group = 4;
  for (let s0 = 0; s0 < slabs; s0 += group) {
    const n = Math.min(group, slabs - s0);
    const origins = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) origins.set([min[0], min[1], min[2] + (s0 + i) * SLAB * cell, 0], i * 4);
    const values = await field.sample(origins, [dims[0], dims[1], SLAB], cell);
    for (let i = 0; i < n; i++) {
      const z0 = (s0 + i) * SLAB;
      const keep = Math.min(SLAB, dims[2] - z0);
      raw.set(values.subarray(i * per, i * per + keep * dims[0] * dims[1]), z0 * dims[0] * dims[1]);
    }
    progress(((s0 + n) / slabs) * 0.7);
  }
  const distances = redistance(raw, dims, cell);
  progress(1);
  return { dims, origin: [...min], cell, distances };
}

function volumeAt(v: Volume, x: number, y: number, z: number): number {
  const c = (p: number, a: number) => Math.min(v.dims[a]! - 1, Math.max(0, Math.round((p - v.origin[a]!) / v.cell)));
  return v.distances[c(x, 0) + c(y, 1) * v.dims[0] + c(z, 2) * v.dims[0] * v.dims[1]]!;
}

/** Blocks of the near box the surface may pass through, chunk by chunk. */
function activeBlocks(t: Terrain, cell: number, volume: Volume): Int3[] {
  const nodes = [0, 1, 2].map((a) => Math.ceil((t.near.max[a]! - t.near.min[a]!) / cell) + 1);
  const counts = nodes.map((n) => Math.ceil(n / BLOCK)) as Int3;
  const out: { b: Int3; chunk: number }[] = [];
  const step = volume.cell;
  for (let bz = 0; bz < counts[2]; bz++) {
    for (let by = 0; by < counts[1]; by++) {
      for (let bx = 0; bx < counts[0]; bx++) {
        const b: Int3 = [bx, by, bz];
        const lo = b.map((v, a) => t.near.min[a]! + (v * BLOCK - 1) * cell - step);
        const hi = b.map((v, a) => t.near.min[a]! + (v * BLOCK + BLOCK + 1) * cell + step);
        let hit = false;
        for (let z = lo[2]!; z <= hi[2]! && !hit; z += step * 0.75) {
          for (let y = lo[1]!; y <= hi[1]! && !hit; y += step * 0.75) {
            for (let x = lo[0]!; x <= hi[0]! && !hit; x += step * 0.75) {
              if (Math.abs(volumeAt(volume, x, y, z)) < step * 1.2) hit = true;
            }
          }
        }
        if (!hit) continue;
        const c = b.map((v) => Math.floor(v / CHUNK));
        const cc = counts.map((n) => Math.ceil(n / CHUNK));
        out.push({ b, chunk: c[0]! + c[1]! * cc[0]! + c[2]! * cc[0]! * cc[1]! });
      }
    }
  }
  out.sort((a, b) => a.chunk - b.chunk);
  return out.map((o) => o.b);
}

async function bakeNear(
  field: FieldOnGpu,
  t: Terrain,
  cell: number,
  volume: Volume,
  coarse: GPUBuffer,
  progress: (f: number) => void,
): Promise<MeshBytes> {
  const blocks = activeBlocks(t, cell, volume);
  const positions = new GrowableF32();
  const indices = new GrowableU32();
  const chunks: { first: number; count: number; key: string }[] = [];
  const dims: Int3 = [BLOCK + 2, BLOCK + 2, BLOCK + 2];
  const per = dims[0] * dims[1] * dims[2];
  const own = { lo: [1, 1, 1] as Int3, hi: [BLOCK + 1, BLOCK + 1, BLOCK + 1] as Int3 };
  for (let i = 0; i < blocks.length; i += BATCH) {
    const batch = blocks.slice(i, i + BATCH);
    const origins = new Float32Array(batch.length * 4);
    batch.forEach((b, k) => origins.set([...b.map((v, a) => t.near.min[a]! + (v * BLOCK - 1) * cell), 0], k * 4));
    const values = await field.sample(origins, dims, cell);
    batch.forEach((b, k) => {
      const key = b.map((v) => Math.floor(v / CHUNK)).join(",");
      const last = chunks[chunks.length - 1];
      if (!last || last.key !== key) chunks.push({ first: indices.length, count: 0, key });
      surfaceNets(
        { values: values.subarray(k * per, (k + 1) * per), dims, origin: [origins[k * 4]!, origins[k * 4 + 1]!, origins[k * 4 + 2]!], cell },
        own,
        { positions, indices },
      );
      chunks[chunks.length - 1]!.count = indices.length - chunks[chunks.length - 1]!.first;
    });
    progress(((i + batch.length) / blocks.length) * 0.6);
  }
  const p = positions.take();
  const idx = indices.take();
  const words = await field.bakeVertices(
    p,
    { buffer: coarse, origin: volume.origin, cell: volume.cell, dims: volume.dims },
    { gradientStep: cell * 0.5, reach: 12, rays: 24 },
    (f) => progress(0.6 + f * 0.4),
  );
  return packMesh(p, idx, words, chunks);
}

function packMesh(p: Float32Array, idx: Uint32Array, words: Uint32Array, ranges: { first: number; count: number }[]): MeshBytes {
  const chunks: MeshChunk[] = ranges
    .filter((r) => r.count > 0)
    .map((r) => {
      const [min, max] = boundsOf(p, idx, r.first, r.count);
      return { first: r.first, count: r.count, min, max };
    });
  const { size, bytes } = encodeMesh({ vertices: interleave(p, words, 3), indices: idx, chunks });
  return { size, bytes: bytes.buffer as ArrayBuffer };
}

async function bakeFar(
  field: FieldOnGpu,
  t: Terrain,
  hf: Heightfield,
  volume: Volume,
  coarse: GPUBuffer,
  progress: (f: number) => void,
): Promise<MeshBytes> {
  const [x0, , z0] = t.near.min;
  const [x1, , z1] = t.near.max;
  const inner = (v: number[]) => v[0]! > x0 + 0.2 && v[0]! < x1 - 0.2 && v[2]! > z0 + 0.2 && v[2]! < z1 - 0.2;
  const sea = t.seaLevel;
  const mesh = heightfieldMesh(hf, {
    cells: 512,
    centre: [0, 0],
    half: HEIGHTFIELD.extent / 2 - 1,
    linear: 0.3,
    tile: 32,
    keep: (a, b, c) => !(inner(a) && inner(b) && inner(c)) && !(a[1]! < sea - 6 && b[1]! < sea - 6 && c[1]! < sea - 6),
    lift: (x, z) => {
      const out = Math.max(x0 - x, x - x1, z0 - z, z - z1);
      return -0.06 * (1 - Math.min(1, Math.max(0, out / 1.5)));
    },
  });
  const words = await field.bakeVertices(
    mesh.positions,
    { buffer: coarse, origin: volume.origin, cell: volume.cell, dims: volume.dims },
    { gradientStep: 0.1, reach: 60, rays: 16 },
    progress,
  );
  return packMesh(mesh.positions, mesh.indices, words, mesh.chunks);
}

/** The scene's surface layers at `size` texels a side: albedo and height, then normal, roughness and occlusion. */
async function bakeSurfaces(scene: keyof typeof SURFACES, size: number, progress: (f: number) => void): Promise<Uint32Array> {
  const g = await (gpu ??= start());
  const { device } = g;
  const texels = size * size;
  const colour = device.createBuffer({ size: texels * 16, usage: STORAGE });
  const material = device.createBuffer({ size: texels * 16, usage: STORAGE });
  const packed = device.createBuffer({ size: texels * 8, usage: STORAGE });
  const job = surfacesShader.structs.SurfaceJob.writer().setAll({ size: [size, 0, 0, 0] });
  job.upload(device);
  const out = new Uint32Array(texels * SURFACE_SLOTS.length * 2);
  try {
    for (const [i, slot] of SURFACE_SLOTS.entries()) {
      const recipe = surfacesShader.structs.Recipe.writer().setAll(recipeFields(SURFACES[scene][slot]));
      recipe.upload(device);
      const group = g.surfaces.bindGroup("surfaces", { job, recipe, colour, material, texels: packed });
      const encoder = device.createCommandEncoder();
      for (const pipeline of [g.surface, g.texels]) {
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(Math.ceil(texels / 64));
        pass.end();
      }
      device.queue.submit([encoder.finish()]);
      const words = new Uint32Array(await readBuffer(device, packed));
      for (let t = 0; t < texels; t++) {
        out[i * texels + t] = words[t * 2]!;
        out[(SURFACE_SLOTS.length + i) * texels + t] = words[t * 2 + 1]!;
      }
      progress((i + 1) / SURFACE_SLOTS.length);
    }
  } finally {
    colour.destroy();
    material.destroy();
    packed.destroy();
  }
  return out;
}

/** Each layer of `base` (colour layers, then surface layers) followed by its mips, layer after layer. */
function withMips(base: Uint32Array, size: number): { texels: Uint32Array; levels: number } {
  const levels = mipLevels(size);
  const per = chainTexels(size, levels);
  const layers = base.length / (size * size);
  const texels = new Uint32Array(per * layers);
  for (let l = 0; l < layers; l++) {
    texels.set(base.subarray(l * size * size, (l + 1) * size * size), l * per);
    buildMips(texels.subarray(l * per, (l + 1) * per), size, levels, l < layers / 2 ? "colour" : "normal");
  }
  return { texels, levels };
}

function halves(v: Float32Array): Uint16Array<ArrayBuffer> {
  const out = new Uint16Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = toHalf(v[i]!);
  return out;
}

async function bake(request: BakeRequest): Promise<BakeResult> {
  const post = (stage: string, fraction: number) => self.postMessage({ id: request.id, stage, fraction });
  if (!swept) {
    swept = true;
    await cache.sweep().catch(() => {});
  }
  const t = request.terrain;
  const scene = request.scene;
  const timings: Record<string, number> = {};
  const cached: Record<string, boolean> = {};
  const read = async (kind: string, inputs: unknown, format: (typeof PRODUCT)[keyof typeof PRODUCT]) => {
    const name = entryName(scene, kind, inputs);
    const product = request.force ? null : await cache.read(name, { format });
    cached[kind] = !!product;
    return { name, product };
  };
  const timed = async <T>(kind: string, f: () => Promise<T>): Promise<T> => {
    const started = performance.now();
    const out = await f();
    timings[kind] = Math.round(performance.now() - started);
    return out;
  };

  post("Reading the cache", 0);
  const landKey = { terrain: t, field: HEIGHTFIELD, gen: GENERATOR.land };
  const volumeKey = { ...landKey, cell: request.volumeCell, gen: [GENERATOR.land, GENERATOR.volume] };
  const nearKey = { ...volumeKey, mesh: request.meshCell, gen: [GENERATOR.land, GENERATOR.volume, GENERATOR.mesh] };
  const farKey = { ...volumeKey, gen: [GENERATOR.land, GENERATOR.volume, GENERATOR.mesh] };
  const seedsKey = { ...volumeKey, fill: request.fill, gen: [GENERATOR.land, GENERATOR.volume, GENERATOR.seeds] };
  const surfacesKey = { recipes: SURFACES[scene], size: request.textureSize, gen: GENERATOR.textures };

  const land = await timed("land", async () => {
    const { name, product } = await read("land", landKey, PRODUCT.heightsR32f);
    if (product) return new Float32Array(product.bytes.slice().buffer);
    post("Shaping and eroding the land", 0.02);
    const hf = buildHeightfield(t, HEIGHTFIELD.size, HEIGHTFIELD.extent, (f) => post("Shaping and eroding the land", 0.02 + f * 0.13));
    await cache
      .write(name, { format: PRODUCT.heightsR32f, size: [HEIGHTFIELD.size, HEIGHTFIELD.size, 1], mips: 1, bytes: new Uint8Array(hf.data.buffer) })
      .catch(() => {});
    return hf.data;
  });
  const hf: Heightfield = { size: HEIGHTFIELD.size, extent: HEIGHTFIELD.extent, centre: [0, 0], data: land };

  const volumeEntry = await read("volume", volumeKey, PRODUCT.volumeR16f);
  const nearEntry = await read("near", nearKey, PRODUCT.mesh);
  const farEntry = await read("far", farKey, PRODUCT.mesh);
  const seedsEntry = await read("seeds", seedsKey, PRODUCT.float4s);
  const surfacesEntry = await read("surfaces", surfacesKey, PRODUCT.textureRgba8);
  const needGpu = !volumeEntry.product || !nearEntry.product || !farEntry.product;

  let field: FieldOnGpu | null = null;
  if (needGpu) {
    const g = await timed("device", () => (gpu ??= start()));
    field = new FieldOnGpu(g.device, g.shader, g, t, land, placeRocks(t, hf));
  }
  try {
    const { volume, volumeHalves } = await timed("volume", async () => {
      const cell = request.volumeCell;
      const dims = [0, 1, 2].map((a) => Math.ceil((t.near.max[a]! - t.near.min[a]!) / cell) + 1) as Int3;
      if (volumeEntry.product) {
        const stored = new Uint16Array(volumeEntry.product.bytes.slice().buffer);
        const distances = new Float32Array(stored.length);
        for (let i = 0; i < distances.length; i++) distances[i] = fromHalf(stored[i]!);
        const v: Volume = { dims, origin: [...t.near.min], cell, distances };
        return { volume: v, volumeHalves: stored };
      }
      post("Sampling the collision volume", 0.15);
      const v = await sampleVolume(field!, t, cell, (f) => post("Sampling the collision volume", 0.15 + f * 0.12));
      const stored = halves(v.distances);
      await cache
        .write(volumeEntry.name, { format: PRODUCT.volumeR16f, size: dims, mips: 1, bytes: new Uint8Array(stored.buffer) })
        .catch(() => {});
      return { volume: v, volumeHalves: stored };
    });
    const coarse = field ? field.upload(volume.distances) : null;

    const near = await timed("near", async () => {
      if (nearEntry.product) return { size: nearEntry.product.size, bytes: nearEntry.product.bytes.slice().buffer };
      post("Building the rock and ground meshes", 0.27);
      const m = await bakeNear(field!, t, request.meshCell, volume, coarse!, (f) =>
        post(f < 0.6 ? "Building the rock and ground meshes" : "Baking normals and sky visibility", 0.27 + f * 0.6),
      );
      await cache.write(nearEntry.name, { format: PRODUCT.mesh, size: m.size, mips: 1, bytes: new Uint8Array(m.bytes) }).catch(() => {});
      return m;
    });
    const far = await timed("far", async () => {
      if (farEntry.product) return { size: farEntry.product.size, bytes: farEntry.product.bytes.slice().buffer };
      post("Meshing the land around", 0.87);
      const m = await bakeFar(field!, t, hf, volume, coarse!, (f) => post("Meshing the land around", 0.87 + f * 0.08));
      await cache.write(farEntry.name, { format: PRODUCT.mesh, size: m.size, mips: 1, bytes: new Uint8Array(m.bytes) }).catch(() => {});
      return m;
    });

    const cell = volume.cell;
    const volumeMin: Vec3 = [volume.origin[0] - cell / 2, volume.origin[1] - cell / 2, volume.origin[2] - cell / 2];
    const volumeMax: Vec3 = [0, 1, 2].map((a) => volume.origin[a]! + (volume.dims[a]! - 0.5) * cell) as Vec3;

    const seeds = await timed("seeds", async () => {
      if (seedsEntry.product) {
        return { seeds: new Float32Array(seedsEntry.product.bytes.slice().buffer), count: seedsEntry.product.size[0] };
      }
      post("Placing particles", 0.96);
      const out = fillParticles(volume.distances, volume.dims, volumeMin, volumeMax, request.fill);
      const seeds = new Float32Array(out.seeds.subarray(0, Math.max(4, out.count * 4)));
      await cache
        .write(seedsEntry.name, { format: PRODUCT.float4s, size: [out.count, 1, 1], mips: 1, bytes: new Uint8Array(seeds.buffer) })
        .catch(() => {});
      return { seeds, count: out.count };
    });

    const surfaces = await timed("surfaces", async () => {
      const size = request.textureSize;
      let base: Uint32Array;
      if (surfacesEntry.product) base = new Uint32Array(surfacesEntry.product.bytes.slice().buffer);
      else {
        post("Painting rock, sand and leaves", 0.97);
        base = await bakeSurfaces(scene, size, (f) => post("Painting rock, sand and leaves", 0.97 + f * 0.02));
        await cache
          .write(surfacesEntry.name, {
            format: PRODUCT.textureRgba8,
            size: [size, size, SURFACE_SLOTS.length * 2],
            mips: 1,
            bytes: new Uint8Array(base.buffer),
          })
          .catch(() => {});
      }
      return withMips(base, size);
    });

    const { domainMin, cell: simCell, grid } = request.fill;
    const sea = seaMask(hf, t.seaLevel, (x, z) =>
      x > domainMin[0] && x < domainMin[0] + (grid[0] - 1) * simCell && z > domainMin[2] && z < domainMin[2] + (grid[2] - 1) * simCell,
    );

    post("Ready", 1);
    const heights = land.slice().buffer;
    return {
      id: request.id,
      size: volume.dims,
      volumeMin,
      volumeMax,
      sdf: volumeHalves.buffer,
      heights,
      sea: sea.buffer as ArrayBuffer,
      near,
      far,
      seeds: seeds.seeds.buffer as ArrayBuffer,
      surfaces: { size: request.textureSize, levels: surfaces.levels, texels: surfaces.texels.buffer as ArrayBuffer },
      count: seeds.count,
      timings,
      cached,
      cacheBytes: await cache.size(),
      cacheDir: cache.dir,
    };
  } finally {
    field?.destroy();
  }
}

self.onmessage = async (event) => {
  const message = event.data;
  try {
    if ("clear" in message) {
      self.postMessage({ id: message.id, cleared: await cache.clear() });
      return;
    }
    const reply = await bake(message);
    self.postMessage(reply, [reply.sdf, reply.heights, reply.sea, reply.near.bytes, reply.far.bytes, reply.seeds, reply.surfaces.texels]);
  } catch (e) {
    self.postMessage({ id: message.id, error: e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e) });
  }
};
