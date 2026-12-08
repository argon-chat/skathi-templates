import { loadShader } from "skathi:gpu";
import sceneryShader from "./shaders/scenery.slang";
import { samplers } from "../gfx/fullscreen";
import type { Vec3 } from "../gfx/math";
import { decodeMesh, VERTEX_BYTES, type MeshChunk } from "../gfx/mesh/packed";
import { blasInputUsage, type TracedMesh } from "../gfx/raytracing";
import { chainTexels } from "../gfx/texture-mips";
import { uploadVolume } from "../gfx/textures";
import type { BakeResult, MeshBytes } from "./bake-protocol";
import { surfaceTiles } from "./surfaces";
import { HEIGHTFIELD, lookFields, shapeFields, STYLE, type Box, type SceneSpec } from "./spec";

export interface Obstacle {
  centre: Vec3;
  radius: number;
}

/** A baked mesh on the GPU: its vertex and index buffers and the chunks to cull and draw. */
export class SceneMesh {
  readonly vertices: GPUBuffer;
  readonly indices: GPUBuffer;
  readonly chunks: MeshChunk[];
  readonly triangles: number;
  readonly bytes: number;
  readonly #label: string;
  readonly #vertexCount: number;

  constructor(device: GPUDevice, mesh: MeshBytes, label: string) {
    this.#label = label;
    const traced = blasInputUsage(device);
    const m = decodeMesh(mesh.size, new Uint8Array(mesh.bytes));
    const buffer = (data: Uint8Array | Uint32Array, usage: number, what: string) => {
      const b = device.createBuffer({ label: `${label} ${what}`, size: Math.max(16, Math.ceil(data.byteLength / 4) * 4), usage });
      if (data.byteLength > 0) device.queue.writeBuffer(b, 0, data);
      return b;
    };
    this.vertices = buffer(m.vertices, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST | traced, "vertices");
    this.indices = buffer(m.indices, GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST | traced, "indices");
    this.chunks = m.chunks;
    this.#vertexCount = m.vertices.byteLength / VERTEX_BYTES;
    this.triangles = m.indices.length / 3;
    this.bytes = m.vertices.byteLength + m.indices.byteLength;
  }

  /** The mesh for a BLAS: the position at the start of each vertex, and the same indices the passes draw. */
  get traced(): TracedMesh {
    return {
      label: this.#label,
      vertices: this.vertices,
      vertexStride: VERTEX_BYTES,
      vertexCount: this.#vertexCount,
      indices: { buffer: this.indices, count: this.triangles * 3 },
    };
  }

  destroy() {
    this.vertices.destroy();
    this.indices.destroy();
  }
}

const surfaceSamplers = new WeakMap<GPUDevice, GPUSampler>();

/** Repeating, trilinear and anisotropic: surface textures are seen at grazing angles all the time. */
function surfaceSampler(device: GPUDevice): GPUSampler {
  let s = surfaceSamplers.get(device);
  if (!s) {
    s = device.createSampler({
      label: "surfaces",
      addressModeU: "repeat",
      addressModeV: "repeat",
      magFilter: "linear",
      minFilter: "linear",
      mipmapFilter: "linear",
      maxAnisotropy: 16,
    });
    surfaceSamplers.set(device, s);
  }
  return s;
}

/** The two surface texture arrays from the worker's texels: colour layers, then detail layers, each with its mips. */
function uploadSurfaces(device: GPUDevice, s: BakeResult["surfaces"], scene: string): [GPUTexture, GPUTexture] {
  const texels = new Uint32Array(s.texels);
  const per = chainTexels(s.size, s.levels);
  const layers = texels.length / per / 2;
  const make = (format: GPUTextureFormat, half: number, what: string) => {
    const texture = device.createTexture({
      label: `${scene} surface ${what}`,
      size: [s.size, s.size, layers],
      format,
      mipLevelCount: s.levels,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    for (let layer = 0; layer < layers; layer++) {
      let offset = (half * layers + layer) * per;
      for (let mip = 0, size = s.size; mip < s.levels; mip++, size = Math.max(1, size >> 1)) {
        device.queue.writeTexture(
          { texture, mipLevel: mip, origin: [0, 0, layer] },
          texels.subarray(offset, offset + size * size),
          { bytesPerRow: size * 4, rowsPerImage: size },
          [size, size, 1],
        );
        offset += size * size;
      }
    }
    return texture;
  };
  return [make("rgba8unorm-srgb", 0, "colour"), make("rgba8unorm", 1, "detail")];
}

/**
 * The scene's half of what the passes bind (`ParameterBlock<WorldBlock> world`): its shape, its look,
 * the collision volume, the land's height field and the fluid's columns; and the baked meshes the
 * scenery pass draws. One bind group serves the scenery passes, the fluid surface and the simulation.
 */
export class SceneWorld {
  readonly shape = sceneryShader.structs.SceneShape.writer();
  readonly look = sceneryShader.structs.SceneLook.writer();
  readonly obstacles: Obstacle[] = [];
  readonly group: GPUBindGroup;
  readonly sdf: GPUTexture;
  readonly heights: GPUTexture;
  readonly sea: GPUTexture;
  readonly near: SceneMesh;
  readonly far: SceneMesh;
  readonly volume: Box;
  /** Albedo and height; normal, roughness and occlusion: one layer per surface slot, with mips. */
  readonly surfaceColour: GPUTexture;
  readonly surfaceDetail: GPUTexture;

  constructor(
    private readonly device: GPUDevice,
    readonly spec: SceneSpec,
    baked: BakeResult,
    readonly columns: GPUBuffer,
    cell: number,
    grid: Vec3,
  ) {
    this.volume = { min: baked.volumeMin, max: baked.volumeMax };
    this.sdf = uploadVolume(device, baked.size, baked.sdf, `${spec.id} collision volume`);
    this.heights = device.createTexture({
      label: `${spec.id} height field`,
      size: [HEIGHTFIELD.size, HEIGHTFIELD.size],
      format: "r32float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture({ texture: this.heights }, baked.heights, { bytesPerRow: HEIGHTFIELD.size * 4 }, [
      HEIGHTFIELD.size,
      HEIGHTFIELD.size,
    ]);
    [this.surfaceColour, this.surfaceDetail] = uploadSurfaces(device, baked.surfaces, spec.id);
    this.sea = device.createTexture({
      label: `${spec.id} sea mask`,
      size: [HEIGHTFIELD.size, HEIGHTFIELD.size],
      format: "r8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture({ texture: this.sea }, baked.sea, { bytesPerRow: HEIGHTFIELD.size }, [HEIGHTFIELD.size, HEIGHTFIELD.size]);
    this.near = new SceneMesh(device, baked.near, `${spec.id} near`);
    this.far = new SceneMesh(device, baked.far, `${spec.id} far`);
    this.writeShape();
    this.look.setAll(lookFields(spec.look, spec.surfaces, surfaceTiles(spec.id), STYLE[spec.id], spec.domainMin, cell, grid)).upload(device);
    const shader = loadShader(device, sceneryShader);
    this.group = shader.bindGroup(
      "world",
      {
        shape: this.shape,
        look: this.look,
        sdf: this.sdf.createView({ dimension: "3d" }),
        heights: this.heights.createView(),
        sea: this.sea.createView(),
        linear: samplers(device).linear,
        columns,
        surfaceColour: this.surfaceColour.createView({ dimension: "2d-array" }),
        surfaceDetail: this.surfaceDetail.createView({ dimension: "2d-array" }),
        surfaceSampler: surfaceSampler(device),
      },
      "world",
    );
  }

  writeShape() {
    this.shape
      .setAll(shapeFields(this.spec.terrain, STYLE[this.spec.id], this.volume, this.obstacles))
      .upload(this.device);
  }

  /** Rewrites the look after the panel changed it, and where the wave paddle stands (world x). */
  updateLook(cell: number, grid: Vec3, paddle?: number) {
    this.look
      .setAll(lookFields(this.spec.look, this.spec.surfaces, surfaceTiles(this.spec.id), STYLE[this.spec.id], this.spec.domainMin, cell, grid, paddle))
      .upload(this.device);
  }

  destroy() {
    this.sdf.destroy();
    this.heights.destroy();
    this.sea.destroy();
    this.near.destroy();
    this.far.destroy();
    this.surfaceColour.destroy();
    this.surfaceDetail.destroy();
  }
}
