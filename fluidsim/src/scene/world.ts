import { loadShader } from "skathi:gpu";
import sceneryShader from "./shaders/scenery.slang";
import { samplers } from "../gfx/fullscreen";
import type { Vec3 } from "../gfx/math";
import { decodeMesh, type MeshChunk } from "../gfx/mesh/packed";
import { uploadVolume } from "../gfx/textures";
import type { BakeResult, MeshBytes } from "./bake-protocol";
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

  constructor(device: GPUDevice, mesh: MeshBytes, label: string) {
    const m = decodeMesh(mesh.size, new Uint8Array(mesh.bytes));
    const buffer = (data: Uint8Array | Uint32Array, usage: number, what: string) => {
      const b = device.createBuffer({ label: `${label} ${what}`, size: Math.max(16, Math.ceil(data.byteLength / 4) * 4), usage });
      if (data.byteLength > 0) device.queue.writeBuffer(b, 0, data);
      return b;
    };
    this.vertices = buffer(m.vertices, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, "vertices");
    this.indices = buffer(m.indices, GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST, "indices");
    this.chunks = m.chunks;
    this.triangles = m.indices.length / 3;
    this.bytes = m.vertices.byteLength + m.indices.byteLength;
  }

  destroy() {
    this.vertices.destroy();
    this.indices.destroy();
  }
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
  readonly near: SceneMesh;
  readonly far: SceneMesh;
  readonly volume: Box;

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
    this.near = new SceneMesh(device, baked.near, `${spec.id} near`);
    this.far = new SceneMesh(device, baked.far, `${spec.id} far`);
    this.writeShape();
    this.look.setAll(lookFields(spec.look, STYLE[spec.id], spec.domainMin, cell, grid)).upload(device);
    const shader = loadShader(device, sceneryShader);
    this.group = shader.bindGroup(
      "world",
      {
        shape: this.shape,
        look: this.look,
        sdf: this.sdf.createView({ dimension: "3d" }),
        heights: this.heights.createView(),
        linear: samplers(device).linear,
        columns,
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
      .setAll(lookFields(this.spec.look, STYLE[this.spec.id], this.spec.domainMin, cell, grid, paddle))
      .upload(this.device);
  }

  destroy() {
    this.sdf.destroy();
    this.heights.destroy();
    this.near.destroy();
    this.far.destroy();
  }
}
