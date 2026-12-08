// Ray tracing with ray queries: the scene's triangles in acceleration structures, and the passes that
// trace them from the G-buffer. A bottom-level structure (BLAS) holds one mesh's triangles; the top-level
// one (TLAS) places the meshes in the world and is what a shader binds. Both are built again only when
// the geometry changes, as on a scene load: nothing in them moves from frame to frame.
//
// Each pass is a shader set of its own that needs `wgpu-ray-query`; a device without the feature never
// loads them, and the renderer keeps to shadow cascades and GTAO.

import { loadShader } from "skathi:gpu";
import occlusionShader from "./shaders/traced/occlusion.slang";
import reflectionsShader from "./shaders/traced/reflections.slang";
import sunShader from "./shaders/traced/sun-visibility.slang";
import type { OcclusionSettings } from "./ao";
import type { FrameConstants } from "./frame";
import { FullscreenPass, type PassOf } from "./fullscreen";
import type { RenderGraph } from "./graph";

/** The features a device needs for ray queries. */
export const RAY_QUERY_FEATURES = ["wgpu-ray-query"] as const;

/** Whether `adapter` can trace rays, and if not, why not. */
export function rayQuerySupport(adapter: GPUAdapter): { ok: true } | { ok: false; reason: string } {
  const missing = RAY_QUERY_FEATURES.filter((f) => !adapter.features.has(f));
  if (missing.length === 0) return { ok: true };
  return { ok: false, reason: "Needs a GPU and driver with ray queries (shader model 6.5 on Windows)." };
}

/** The usage a vertex or index buffer needs beside its own to be read by a BLAS build. */
export function blasInputUsage(device: GPUDevice): number {
  return device.features.has("wgpu-ray-query") ? GPUBufferUsage.BLAS_INPUT : 0;
}

/** A triangle mesh for a BLAS: float32x3 positions at the start of each vertex, and uint32 indices or none. */
export interface TracedMesh {
  label: string;
  vertices: GPUBuffer;
  vertexStride: number;
  vertexCount: number;
  indices?: { buffer: GPUBuffer; count: number };
}

/** What the GPU has to do before the meshes can be read, recorded into the build's encoder. */
export type MeshPreparation = (encoder: GPUCommandEncoder) => void;

const MAX_INSTANCES = 16;

/** The scene's triangles as ray queries see them: one BLAS per mesh, one TLAS placing them all. */
export class AccelerationStructures {
  readonly tlas: GPUTlas;
  #meshes: { mesh: TracedMesh; blas: GPUBlas }[] = [];
  #prepare: MeshPreparation | null = null;
  #built = false;
  /** Triangles in the structures. */
  triangles = 0;

  constructor(private readonly device: GPUDevice) {
    this.tlas = device.createTlas({ label: "scene", maxInstances: MAX_INSTANCES });
  }

  /** Replaces the meshes; the structures are built on the next `build`, after `prepare` has run. */
  setMeshes(meshes: readonly TracedMesh[], prepare: MeshPreparation | null = null) {
    for (const m of this.#meshes) m.blas.destroy();
    if (meshes.length > MAX_INSTANCES) throw new RangeError(`At most ${MAX_INSTANCES} meshes, not ${meshes.length}`);
    const opaque = GPUAccelerationStructureGeometryFlags.OPAQUE;
    this.#meshes = meshes.map((mesh) => ({
      mesh,
      blas: this.device.createBlas({
        label: mesh.label,
        flags: GPUAccelerationStructureFlags.PREFER_FAST_TRACE,
        triangles: [
          {
            vertexFormat: "float32x3",
            vertexCount: mesh.vertexCount,
            ...(mesh.indices ? { indexFormat: "uint32" as const, indexCount: mesh.indices.count } : {}),
            flags: opaque,
          },
        ],
      }),
    }));
    for (let i = 0; i < MAX_INSTANCES; i++) {
      const m = this.#meshes[i];
      this.tlas.setInstance(i, m ? { blas: m.blas, customData: i } : null);
    }
    this.triangles = meshes.reduce((n, m) => n + (m.indices ? m.indices.count : m.vertexCount) / 3, 0);
    this.#prepare = prepare;
    this.#built = false;
  }

  /** Whether there is anything to trace. */
  get empty(): boolean {
    return this.#meshes.length === 0;
  }

  /** Whether the next `build` has work to do. */
  get stale(): boolean {
    return !this.#built && !this.empty;
  }

  /** Builds the structures if the meshes changed since the last build. */
  build(encoder: GPUCommandEncoder) {
    if (!this.stale) return;
    this.#prepare?.(encoder);
    encoder.buildAccelerationStructures(
      this.#meshes.map(({ mesh, blas }) => ({
        blas,
        triangles: [
          {
            vertexBuffer: mesh.vertices,
            vertexStride: mesh.vertexStride,
            ...(mesh.indices ? { indexBuffer: mesh.indices.buffer } : {}),
          },
        ],
      })),
      [this.tlas],
    );
    this.#built = true;
  }

  destroy() {
    for (const m of this.#meshes) m.blas.destroy();
    this.#meshes = [];
    this.tlas.destroy();
  }
}

export interface TracedSunSettings {
  /** Rays per pixel toward the sun's disc. */
  rays: number;
  /** About how long an edge of the meshes is (m): how far a ray steps over the neighbouring facets. */
  facet: number;
}

/** The passes that trace the acceleration structures: sun visibility, ambient occlusion, reflection hits. */
export class RayTracedPasses {
  readonly structures: AccelerationStructures;
  readonly #sun: PassOf<typeof sunShader>;
  readonly #occlusion: PassOf<typeof occlusionShader>;
  readonly #reflections: PassOf<typeof reflectionsShader>;
  readonly #sunData = sunShader.structs.TracedSunVisibility.writer();
  readonly #occlusionData = occlusionShader.structs.TracedOcclusion.writer();
  readonly #reflectionData = reflectionsShader.structs.TracedReflections.writer();

  constructor(
    private readonly device: GPUDevice,
    private readonly frame: FrameConstants,
  ) {
    this.structures = new AccelerationStructures(device);
    this.#sun = new FullscreenPass(device, loadShader(device, sunShader), "ray-traced sun visibility");
    this.#occlusion = new FullscreenPass(device, loadShader(device, occlusionShader), "ray-traced occlusion");
    this.#reflections = new FullscreenPass(device, loadShader(device, reflectionsShader), "ray-traced reflections");
    this.#reflectionData.setAll({ settings: [60, 0, 0, 0] }).upload(device);
  }

  /** Builds the acceleration structures first in the frame when the scene changed. */
  addBuild(graph: RenderGraph) {
    if (!this.structures.stale) return;
    graph.addPass({
      name: "Acceleration structures",
      reads: [],
      writes: [],
      output: true,
      run: (ctx) => this.structures.build(ctx.encoder),
    });
  }

  /** How much of the sun's disc each pixel sees, into `io.target` (r8unorm). */
  addSunVisibility(graph: RenderGraph, io: { depth: string; normals: string; target: string }, s: TracedSunSettings) {
    graph.createTexture(io.target, { format: "r8unorm", visual: "mask" });
    this.#sunData.setAll({ settings: [s.rays, 250, s.facet, 0] }).upload(this.device);
    graph.addPass({
      name: "Ray-traced sun visibility",
      reads: [io.depth, io.normals],
      writes: [io.target],
      run: (ctx) => {
        const depth = ctx.view(io.depth);
        const normals = ctx.view(io.normals);
        const group = this.#sun.groups.get([depth, normals], () =>
          this.#sun.shader.bindGroup("tracedSunVisibility", {
            tracedSunVisibility: this.#sunData,
            scene: this.structures.tlas,
            depth,
            normals,
          }),
        );
        this.#sun.draw(
          ctx.encoder,
          [{ view: ctx.view(io.target), format: "r8unorm" }],
          [group, this.frame.group],
          ctx.timing(),
        );
      },
    });
  }

  /** Ambient occlusion and bent normals in GTAO's format, into `io.target` (rgba8unorm), before its blur. */
  addOcclusion(
    graph: RenderGraph,
    io: { depth: string; normals: string; target: string },
    s: OcclusionSettings & { rays: number },
  ) {
    this.#occlusionData.setAll({ settings: [s.radius, s.strength, s.rays, 0] }).upload(this.device);
    graph.addPass({
      name: "Ray-traced ambient occlusion",
      reads: [io.depth, io.normals],
      writes: [io.target],
      run: (ctx) => {
        const depth = ctx.view(io.depth);
        const normals = ctx.view(io.normals);
        const group = this.#occlusion.groups.get([depth, normals], () =>
          this.#occlusion.shader.bindGroup("tracedOcclusion", {
            tracedOcclusion: this.#occlusionData,
            scene: this.structures.tlas,
            depth,
            normals,
          }),
        );
        this.#occlusion.draw(
          ctx.encoder,
          [{ view: ctx.view(io.target), format: "rgba8unorm" }],
          [group, this.frame.group],
          ctx.timing(),
        );
      },
    });
  }

  /** Where the reflections of a liquid surface hit the scenery, into `io.target` (rgba16float). */
  addReflections(graph: RenderGraph, io: { fluidDepth: string; target: string }) {
    graph.createTexture(io.target, { format: "rgba16float", visual: "scalar" });
    graph.addPass({
      name: "Ray-traced reflections",
      reads: [io.fluidDepth],
      writes: [io.target],
      run: (ctx) => {
        const fluidDepth = ctx.view(io.fluidDepth);
        const group = this.#reflections.groups.get([fluidDepth], () =>
          this.#reflections.shader.bindGroup("tracedReflections", {
            tracedReflections: this.#reflectionData,
            scene: this.structures.tlas,
            fluidDepth,
          }),
        );
        this.#reflections.draw(
          ctx.encoder,
          [{ view: ctx.view(io.target), format: "rgba16float", clear: [-1, 0, 0, 0] }],
          [group, this.frame.group],
          ctx.timing(),
        );
      },
    });
  }

  destroy() {
    this.structures.destroy();
  }
}
