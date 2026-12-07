// The scene worker: gives the page a scene's distance volume and starting particles. Each comes from the
// bake cache when it holds them; otherwise the volume is baked on the worker's own GPU device (the same
// `terrain.slang` the page uses) in slabs, the particles are filled against it on this thread, and both are
// written back to the cache. The page's window keeps drawing meanwhile.

import { loadShader, readBuffer } from "skathi:gpu";
import bakeShader from "./shaders/bake.slang";
import { BakeCache } from "./bake-cache";
import { entryName, PRODUCT } from "./bake-format";
import {
  fillParticles,
  fromHalf,
  toHalf,
  type BakeMessage,
  type BakeReply,
  type BakeRequest,
  type BakeResult,
} from "./bake-protocol";
import type { Vec3 } from "../gfx/math";

declare const self: DedicatedWorkerGlobalScope<BakeMessage, BakeReply>;

const SLABS = 8;
const cache = new BakeCache();
let swept = false;

async function start() {
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) throw new Error("no GPU adapter in the scene worker");
  const device = await adapter.requestDevice();
  const shader = loadShader(device, bakeShader);
  const pipeline = device.createComputePipeline({
    label: "bake sdf",
    layout: shader.pipelineLayout,
    compute: shader.compute,
  });
  return { device, shader, pipeline };
}
let gpu: ReturnType<typeof start> | null = null;

const xyz = (v: readonly number[] | undefined): Vec3 => [v?.[0] ?? 0, v?.[1] ?? 0, v?.[2] ?? 0];

/** The distance volume as floats, baked on the GPU a slab of z slices at a time. */
async function bakeVolume(request: BakeRequest, progress: (f: number) => void): Promise<Float32Array> {
  gpu ??= start();
  const { device, shader, pipeline } = await gpu;
  const [nx, ny, nz] = request.size;
  const shape = bakeShader.structs.SceneShape.writer().setAll(request.shape);
  const params = bakeShader.structs.BakeSdf.writer();
  const distances = device.createBuffer({
    label: "baked distances",
    size: nx * ny * nz * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const group = shader.bindGroup("bakeSdf", { bakeSdf: params, shape, distances });
  const depth = Math.ceil(nz / SLABS);
  try {
    for (let z = 0; z < nz; z += depth) {
      params.set("size", [nx, ny, nz, z]).upload(device);
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(...shader.dispatchSize(nx, ny, Math.min(depth, nz - z)));
      pass.end();
      device.queue.submit([encoder.finish()]);
      await device.queue.onSubmittedWorkDone();
      progress(Math.min(1, (z + depth) / nz));
    }
    return new Float32Array(await readBuffer(device, distances));
  } finally {
    distances.destroy();
  }
}

async function bake(request: BakeRequest): Promise<BakeResult> {
  const post = (stage: string, fraction: number) => self.postMessage({ id: request.id, stage, fraction });
  if (!swept) {
    swept = true;
    await cache.sweep().catch(() => {});
  }
  const size = request.size;
  const voxels = size[0] * size[1] * size[2];
  const sdfName = entryName(request.scene, "sdf", { shape: request.shape, size });
  const seedsName = entryName(request.scene, "seeds", { shape: request.shape, size, fill: request.fill });

  const started = performance.now();
  post("Reading the cache", 0);
  let halves: Uint16Array<ArrayBuffer>;
  let floats: Float32Array | null = null;
  const cachedSdf = request.force ? null : await cache.read(sdfName, { format: PRODUCT.volumeR16f, size });
  if (cachedSdf) halves = new Uint16Array(cachedSdf.bytes.slice().buffer);
  else {
    floats = await bakeVolume(request, (f) => post("Baking the distance volume", f * 0.8));
    halves = new Uint16Array(voxels);
    for (let i = 0; i < voxels; i++) halves[i] = toHalf(floats[i] ?? 0);
    post("Saving the bake", 0.85);
    await cache
      .write(sdfName, { format: PRODUCT.volumeR16f, size, mips: 1, bytes: new Uint8Array(halves.buffer) })
      .catch(() => {});
  }
  const bakeMs = performance.now() - started;

  const filled = performance.now();
  let seeds: Float32Array<ArrayBuffer>;
  let count: number;
  const cachedSeeds = request.force ? null : await cache.read(seedsName, { format: PRODUCT.float4s });
  if (cachedSeeds) {
    seeds = new Float32Array(cachedSeeds.bytes.slice().buffer);
    count = cachedSeeds.size[0];
  } else {
    post("Placing particles", 0.9);
    if (!floats) {
      floats = new Float32Array(voxels);
      for (let i = 0; i < voxels; i++) floats[i] = fromHalf(halves[i] ?? 0);
    }
    const out = fillParticles(floats, size, xyz(request.shape.boundsMin), xyz(request.shape.boundsMax), request.fill);
    count = out.count;
    seeds = new Float32Array(out.seeds.subarray(0, Math.max(4, count * 4)));
    await cache
      .write(seedsName, { format: PRODUCT.float4s, size: [count, 1, 1], mips: 1, bytes: new Uint8Array(seeds.buffer) })
      .catch(() => {});
  }
  post("Ready", 1);
  return {
    id: request.id,
    size,
    sdf: halves.buffer,
    seeds: seeds.buffer,
    count,
    bakeMs,
    fillMs: performance.now() - filled,
    cached: { sdf: !!cachedSdf, seeds: !!cachedSeeds },
    cacheBytes: await cache.size(),
    cacheDir: cache.dir,
  };
}

self.onmessage = async (event) => {
  const message = event.data;
  try {
    if ("clear" in message) {
      self.postMessage({ id: message.id, cleared: await cache.clear() });
      return;
    }
    const reply = await bake(message);
    self.postMessage(reply, [reply.sdf, reply.seeds]);
  } catch (e) {
    self.postMessage({ id: message.id, error: e instanceof Error ? e.message : String(e) });
  }
};
