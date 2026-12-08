// The opaque scenery's passes, in frame order: G-buffer (the baked meshes, then props, then the open sea
// and obstacles, all into one G-buffer and depth), sun shadow map, sun shadows, deferred lighting. Each
// reads and writes graph textures by name; see the shader of each for why it sits where it does.

import { loadShader, type LoadedShader } from "skathi:gpu";
import openSeaShader from "./shaders/open-sea.slang";
import lightingShader from "./shaders/lighting.slang";
import poseShader from "./shaders/prop-pose.slang";
import propsShader from "./shaders/props.slang";
import sceneryShader from "./shaders/scenery.slang";
import shadowShader from "./shaders/shadows.slang";
import { CASCADE_COUNT } from "../gfx/cascades";
import { SHADOW_CASCADES, type FrameConstants } from "../gfx/frame";
import { boxInFrustum, frustumPlanes } from "../gfx/math";
import { FullscreenPass, samplers, type PassOf } from "../gfx/fullscreen";
import type { RenderGraph } from "../gfx/graph";
import { blasInputUsage, type MeshPreparation, type TracedMesh } from "../gfx/raytracing";
import { buildPropMesh, PROP_KINDS, scatterProps, type PropInstances, type PropMesh } from "./props";
import type { SceneSpec } from "./spec";
import type { SceneWorld } from "./world";

export interface GBufferNames {
  albedo: string;
  normals: string;
  emission: string;
  occlusion: string;
  motion: string;
  depth: string;
}

/** The G-buffer's targets in attachment order, with their formats. */
export const GBUFFER_FORMATS: readonly GPUTextureFormat[] = [
  "rgba8unorm-srgb",
  "rgba16float",
  "rgba16float",
  "rgba8unorm",
  "rg16float",
];

const colourTargets = (out: GBufferNames) => [out.albedo, out.normals, out.emission, out.occlusion, out.motion];

/** The device feature the wireframe view needs. */
export const WIREFRAME_FEATURE = "wgpu-polygon-mode-line";

/** A G-buffer pipeline's state for the wireframe view: albedo only, as lines over the frame's depth. */
const wireframe = {
  targets: GBUFFER_FORMATS.map((format, i) => (i === 0 ? { format } : null)),
  depthStencil: {
    format: "depth32float",
    depthWriteEnabled: false,
    depthCompare: "less-equal",
    depthBias: -1,
    depthBiasSlopeScale: -1,
  },
} as const satisfies { targets: (GPUColorTargetState | null)[]; depthStencil: GPUDepthStencilState };

/** The baked meshes of the land and rocks, culled by chunk against the view: the first opaque pass. */
export class SceneryPass {
  readonly #pipeline: GPURenderPipeline;
  readonly #depthPipeline: GPURenderPipeline;
  readonly #shadowPipeline: GPURenderPipeline;
  readonly #wirePipeline: GPURenderPipeline | null;
  /** Triangles drawn last frame, of how many. */
  drawn = { triangles: 0, total: 0 };

  constructor(
    device: GPUDevice,
    private readonly frame: FrameConstants,
  ) {
    const shader = loadShader(device, sceneryShader);
    const buffers = [sceneryShader.structs.SceneryVertex.vertexLayout()];
    this.#pipeline = device.createRenderPipeline({
      label: "scenery",
      layout: shader.pipelineLayout,
      vertex: { module: shader.module, entryPoint: "sceneryVertex", buffers },
      fragment: {
        module: shader.module,
        entryPoint: "sceneryFragment",
        targets: GBUFFER_FORMATS.map((format) => ({ format })),
      },
      primitive: { topology: "triangle-list", cullMode: "back", frontFace: "ccw" },
      depthStencil: { format: "depth32float", depthWriteEnabled: false, depthCompare: "less-equal" },
    });
    this.#depthPipeline = device.createRenderPipeline({
      label: "scenery depth",
      layout: shader.pipelineLayout,
      vertex: { module: shader.module, entryPoint: "sceneryVertex", buffers },
      primitive: { topology: "triangle-list", cullMode: "back", frontFace: "ccw" },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "less" },
    });
    this.#shadowPipeline = device.createRenderPipeline({
      label: "scenery shadow map",
      layout: shader.pipelineLayout,
      vertex: { module: shader.module, entryPoint: "sceneryShadowVertex", buffers },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: {
        format: "depth32float",
        depthWriteEnabled: true,
        depthCompare: "less",
        depthBias: 2,
        depthBiasSlopeScale: 2,
      },
    });
    this.#wirePipeline = device.features.has(WIREFRAME_FEATURE)
      ? device.createRenderPipeline({
          label: "scenery wireframe",
          layout: shader.pipelineLayout,
          vertex: { module: shader.module, entryPoint: "sceneryVertex", buffers },
          fragment: { module: shader.module, entryPoint: "sceneryFragment", targets: wireframe.targets },
          primitive: { topology: "triangle-list", cullMode: "back", frontFace: "ccw", polygonMode: "line" },
          depthStencil: wireframe.depthStencil,
        })
      : null;
  }

  /** Draws the meshes' edges into an open wireframe pass. */
  drawWireframe(pass: GPURenderPassEncoder, world: SceneWorld) {
    if (!this.#wirePipeline) return;
    pass.setPipeline(this.#wirePipeline);
    pass.setBindGroup(0, this.frame.group);
    pass.setBindGroup(1, world.group);
    const vp = this.frame.viewProj;
    this.#drawMeshes(pass, world, vp ? frustumPlanes(vp) : null);
  }

  #drawMeshes(pass: GPURenderPassEncoder, world: SceneWorld, planes: Float32Array | null, instance = 0) {
    let triangles = 0;
    let total = 0;
    for (const mesh of [world.near, world.far]) {
      pass.setVertexBuffer(0, mesh.vertices);
      pass.setIndexBuffer(mesh.indices, "uint32");
      for (const c of mesh.chunks) {
        total += c.count / 3;
        if (planes && !boxInFrustum(planes, c.min, c.max)) continue;
        pass.drawIndexed(c.count, 1, c.first, 0, instance);
        triangles += c.count / 3;
      }
    }
    return { triangles, total };
  }

  add(graph: RenderGraph, world: SceneWorld, out: GBufferNames) {
    const names = colourTargets(out);
    graph.createTexture(out.albedo, { format: "rgba8unorm-srgb", visual: "color" });
    graph.createTexture(out.normals, { format: "rgba16float", visual: "normal" });
    graph.createTexture(out.emission, { format: "rgba16float", visual: "hdr" });
    graph.createTexture(out.occlusion, { format: "rgba8unorm", visual: "color" });
    graph.createTexture(out.motion, { format: "rg16float", visual: "color" });
    graph.createTexture(out.depth, { format: "depth32float", visual: "depth" });
    let planes: Float32Array | null = null;
    graph.addPass({
      name: "Depth prepass (scenery meshes)",
      reads: [],
      writes: [out.depth],
      run: (ctx) => {
        const pass = ctx.encoder.beginRenderPass({
          label: "scenery depth",
          colorAttachments: [],
          depthStencilAttachment: { view: ctx.view(out.depth), depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: 1 },
          ...ctx.timing(),
        });
        pass.setPipeline(this.#depthPipeline);
        pass.setBindGroup(0, this.frame.group);
        pass.setBindGroup(1, world.group);
        const vp = this.frame.viewProj;
        planes = vp ? frustumPlanes(vp) : null;
        this.drawn = this.#drawMeshes(pass, world, planes);
        pass.end();
      },
    });
    graph.addPass({
      name: "G-buffer (scenery meshes)",
      reads: [],
      writes: [...names, out.depth],
      run: (ctx) => {
        const pass = ctx.encoder.beginRenderPass({
          label: "scenery",
          colorAttachments: names.map((name) => ({
            view: ctx.view(name),
            loadOp: "clear" as const,
            storeOp: "store" as const,
            clearValue: [0, 0, 0, 0],
          })),
          depthStencilAttachment: { view: ctx.view(out.depth), depthLoadOp: "load", depthStoreOp: "store" },
          ...ctx.timing(),
        });
        pass.setPipeline(this.#pipeline);
        pass.setBindGroup(0, this.frame.group);
        pass.setBindGroup(1, world.group);
        this.#drawMeshes(pass, world, planes);
        pass.end();
      },
    });
  }

  /** Draws the meshes into an open pass of shadow cascade `cascade`, culled against its box. */
  drawShadows(pass: GPURenderPassEncoder, world: SceneWorld, cascade: number) {
    pass.setPipeline(this.#shadowPipeline);
    pass.setBindGroup(0, this.frame.group);
    pass.setBindGroup(1, world.group);
    const m = this.frame.cascades[cascade];
    this.#drawMeshes(pass, world, m ? frustumPlanes(m) : null, cascade);
  }
}

/** The open sea out to the horizon and the dropped obstacles, depth-tested against the meshes. */
export class OpenSeaPass {
  readonly #pass: PassOf<typeof openSeaShader>;

  constructor(
    device: GPUDevice,
    private readonly frame: FrameConstants,
  ) {
    const shader = loadShader(device, openSeaShader);
    this.#pass = new FullscreenPass(device, shader, "open sea", {
      vertex: { module: shader.module, entryPoint: "cover" },
      fragment: { module: shader.module, entryPoint: "openSea" },
    });
  }

  add(graph: RenderGraph, world: SceneWorld, out: GBufferNames) {
    const names = colourTargets(out);
    graph.addPass({
      name: "G-buffer (open sea, obstacles)",
      reads: [],
      writes: [...names, out.depth],
      run: (ctx) => {
        this.#pass.draw(
          ctx.encoder,
          names.map((name, i) => ({ view: ctx.view(name), format: GBUFFER_FORMATS[i]!, load: true })),
          [this.frame.group, world.group],
          ctx.timing(),
          { view: ctx.view(out.depth), format: "depth32float", write: true, compare: "less", load: true },
        );
      },
    });
  }
}

/**
 * The scenery meshes and the props as lines in their albedo, hidden where the frame's opaque depth is
 * nearer: a view for the frame debugger, so the graph runs it only while it is shown.
 */
export function addWireframe(
  graph: RenderGraph,
  world: SceneWorld,
  meshes: { scenery: SceneryPass; props: PropsPass },
  io: { depth: string; target: string },
) {
  graph.createTexture(io.target, { format: "rgba8unorm-srgb", visual: "color", debugOnly: true });
  graph.addPass({
    name: "Wireframe",
    reads: [io.depth],
    writes: [io.target],
    run: (ctx) => {
      const pass = ctx.encoder.beginRenderPass({
        label: "wireframe",
        colorAttachments: wireframe.targets.map((t) =>
          t ? { view: ctx.view(io.target), loadOp: "clear" as const, storeOp: "store" as const, clearValue: [0.02, 0.02, 0.025, 1] } : null,
        ),
        depthStencilAttachment: { view: ctx.view(io.depth), depthLoadOp: "load", depthStoreOp: "store" },
        ...ctx.timing(),
      });
      meshes.scenery.drawWireframe(pass, world);
      meshes.props.drawWireframe(pass, world);
      pass.end();
    },
  });
}

interface PropInstanceSet {
  spec: SceneSpec;
  buffer: GPUBuffer;
  group: GPUBindGroup;
  ranges: PropInstances["ranges"];
  /** The buffers that pose every instance in world space for the ray-traced scene, made on first use. */
  posed: GPUBuffer[];
}

/** Bytes between the pose jobs of two kinds: the alignment of a dynamic uniform offset. */
const POSE_JOB_STRIDE = 256;

/** Scenery props drawn into the G-buffer after the scenery meshes, with a depth test against them. */
export class PropsPass {
  readonly #shader: LoadedShader<typeof propsShader>;
  readonly #pipeline: GPURenderPipeline;
  readonly #shadowPipeline: GPURenderPipeline;
  readonly #wirePipeline: GPURenderPipeline | null;
  readonly #mesh: PropMesh;
  readonly #vertices: GPUBuffer;
  readonly #cascades: { texture: GPUTexture; layers: GPUTextureView[] };
  #instances: PropInstanceSet | null = null;

  constructor(
    private readonly device: GPUDevice,
    private readonly frame: FrameConstants,
  ) {
    this.#shader = loadShader(device, propsShader);
    this.#pipeline = device.createRenderPipeline({
      label: "props",
      layout: this.#shader.pipelineLayout,
      vertex: { module: this.#shader.module, entryPoint: "propVertex" },
      fragment: {
        module: this.#shader.module,
        entryPoint: "propFragment",
        targets: GBUFFER_FORMATS.map((format) => ({ format })),
      },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "less" },
    });
    this.#shadowPipeline = device.createRenderPipeline({
      label: "props shadow map",
      layout: this.#shader.pipelineLayout,
      vertex: { module: this.#shader.module, entryPoint: "propShadowVertex" },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: {
        format: "depth32float",
        depthWriteEnabled: true,
        depthCompare: "less",
        depthBias: 2,
        depthBiasSlopeScale: 2,
      },
    });
    this.#wirePipeline = device.features.has(WIREFRAME_FEATURE)
      ? device.createRenderPipeline({
          label: "props wireframe",
          layout: this.#shader.pipelineLayout,
          vertex: { module: this.#shader.module, entryPoint: "propVertex" },
          fragment: { module: this.#shader.module, entryPoint: "propFragment", targets: wireframe.targets },
          primitive: { topology: "triangle-list", cullMode: "none", polygonMode: "line" },
          depthStencil: wireframe.depthStencil,
        })
      : null;
    const texture = device.createTexture({
      label: "sun shadow cascades",
      size: [SHADOW_CASCADES.size, SHADOW_CASCADES.size, CASCADE_COUNT],
      format: "depth32float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    this.#cascades = {
      texture,
      layers: Array.from({ length: CASCADE_COUNT }, (_, i) =>
        texture.createView({ dimension: "2d", baseArrayLayer: i, arrayLayerCount: 1 }),
      ),
    };
    this.#mesh = buildPropMesh();
    this.#vertices = device.createBuffer({
      label: "prop vertices",
      size: this.#mesh.vertices.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this.#vertices, 0, this.#mesh.vertices);
  }

  #instancesFor(spec: SceneSpec) {
    if (this.#instances?.spec === spec) return this.#instances;
    this.#instances?.buffer.destroy();
    for (const b of this.#instances?.posed ?? []) b.destroy();
    const scattered = scatterProps(spec.props, spec.terrain.seed);
    const buffer = this.device.createBuffer({
      label: "prop instances",
      size: Math.max(48, scattered.data.byteLength),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    if (scattered.data.byteLength > 0) this.device.queue.writeBuffer(buffer, 0, scattered.data);
    const group = this.#shader.bindGroup("props", { vertices: this.#vertices, instances: buffer });
    this.#instances = { spec, buffer, group, ranges: scattered.ranges, posed: [] };
    return this.#instances;
  }

  /**
   * The props as one mesh for the ray-traced scene: every instance posed in the world as the props pass
   * draws it at time 0, three vertices per triangle, and the compute step that poses them. Null when the
   * scene has no props.
   */
  traced(world: SceneWorld): { mesh: TracedMesh; prepare: MeshPreparation } | null {
    const instances = this.#instancesFor(world.spec);
    let vertexCount = 0;
    const jobs = new Uint32Array((POSE_JOB_STRIDE / 4) * PROP_KINDS.length);
    PROP_KINDS.forEach((kind, k) => {
      const mesh = this.#mesh.ranges[kind];
      const inst = instances.ranges[kind];
      jobs.set([mesh.first, mesh.count, inst.first, vertexCount], (k * POSE_JOB_STRIDE) / 4);
      vertexCount += mesh.count * inst.count;
    });
    if (vertexCount === 0) return null;
    for (const b of instances.posed) b.destroy();
    const posed = this.device.createBuffer({
      label: "posed props",
      size: vertexCount * 16,
      usage: GPUBufferUsage.STORAGE | blasInputUsage(this.device),
    });
    const shader = loadShader(this.device, poseShader);
    const pipeline = this.device.createComputePipeline({
      label: "pose props",
      layout: shader.pipelineLayout,
      compute: { module: shader.module, entryPoint: "poseProps" },
    });
    const jobBuffer = this.device.createBuffer({
      label: "prop pose jobs",
      size: jobs.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(jobBuffer, 0, jobs);
    instances.posed = [posed, jobBuffer];
    const group = shader.bindGroup("pose", {
      vertices: this.#vertices,
      instances: instances.buffer,
      posed,
      job: { buffer: jobBuffer, offset: 0, size: 16 },
    });
    const workgroup = poseShader.entryPoints.poseProps.workgroupSize[0];
    const prepare = (encoder: GPUCommandEncoder) => {
      const pass = encoder.beginComputePass({ label: "pose props" });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, world.group);
      PROP_KINDS.forEach((kind, k) => {
        const count = this.#mesh.ranges[kind].count;
        const inst = instances.ranges[kind].count;
        if (count === 0 || inst === 0) return;
        pass.setBindGroup(1, group, [k * POSE_JOB_STRIDE]);
        pass.dispatchWorkgroups(Math.ceil(count / workgroup), inst);
      });
      pass.end();
    };
    return { mesh: { label: "props", vertices: posed, vertexStride: 16, vertexCount }, prepare };
  }

  #draw(pass: GPURenderPassEncoder, pipeline: GPURenderPipeline, world: SceneWorld, instances: PropInstanceSet, cascade = 0) {
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.frame.group);
    pass.setBindGroup(1, world.group);
    pass.setBindGroup(2, instances.group);
    for (const kind of PROP_KINDS) {
      const mesh = this.#mesh.ranges[kind];
      const inst = instances.ranges[kind];
      if (inst.count > 0) pass.draw(mesh.count, inst.count, mesh.first, inst.first + (cascade << 16));
    }
  }

  add(graph: RenderGraph, world: SceneWorld, out: GBufferNames) {
    const instances = this.#instancesFor(world.spec);
    if (PROP_KINDS.every((k) => instances.ranges[k].count === 0)) return;
    graph.addPass({
      name: "Props",
      reads: [],
      writes: [...colourTargets(out), out.depth],
      run: (ctx) => {
        const pass = ctx.encoder.beginRenderPass({
          label: "props",
          colorAttachments: colourTargets(out).map((name) => ({
            view: ctx.view(name),
            loadOp: "load" as const,
            storeOp: "store" as const,
          })),
          depthStencilAttachment: { view: ctx.view(out.depth), depthLoadOp: "load", depthStoreOp: "store" },
          ...ctx.timing(),
        });
        this.#draw(pass, this.#pipeline, world, instances);
        pass.end();
      },
    });
  }

  /** Draws the props' edges into an open wireframe pass. */
  drawWireframe(pass: GPURenderPassEncoder, world: SceneWorld) {
    if (this.#wirePipeline) this.#draw(pass, this.#wirePipeline, world, this.#instancesFor(world.spec));
  }

  /**
   * The sun's shadow cascades of the scenery meshes and the props: their depth seen from the sun over
   * each slice of the view, which the shadow pass compares against.
   */
  addShadowMap(graph: RenderGraph, world: SceneWorld, scenery: SceneryPass, target: string) {
    graph.importTexture(target, this.#cascades.texture);
    const instances = this.#instancesFor(world.spec);
    graph.addPass({
      name: "Sun shadow cascades",
      reads: [],
      writes: [target],
      run: (ctx) => {
        for (let cascade = 0; cascade < CASCADE_COUNT; cascade++) {
          const pass = ctx.encoder.beginRenderPass({
            label: `shadow cascade ${cascade}`,
            colorAttachments: [],
            depthStencilAttachment: {
              view: this.#cascades.layers[cascade]!,
              depthClearValue: 1,
              depthLoadOp: "clear",
              depthStoreOp: "store",
            },
            ...ctx.timing(),
          });
          scenery.drawShadows(pass, world, cascade);
          this.#draw(pass, this.#shadowPipeline, world, instances, cascade);
          pass.end();
        }
      },
    });
  }

  destroy() {
    this.#cascades.texture.destroy();
    this.#vertices.destroy();
    this.#instances?.buffer.destroy();
    for (const b of this.#instances?.posed ?? []) b.destroy();
  }
}

/**
 * How much sunlight reaches each opaque pixel: from the shadow cascades (`io.map`), or from the ray-traced
 * sun visibility (`io.traced`), with the fluid's own shadow on top.
 */
export class ShadowPass {
  readonly #pass: PassOf<typeof shadowShader>;
  readonly #cascaded = shadowShader.structs.SunShadows.writer();
  readonly #traced = shadowShader.structs.SunShadows.writer();
  /** Stand in for the input the chosen source does not read. */
  readonly #noMap: GPUTextureView;
  readonly #noTrace: GPUTextureView;

  constructor(
    device: GPUDevice,
    private readonly frame: FrameConstants,
  ) {
    this.#pass = new FullscreenPass(device, loadShader(device, shadowShader), "sun shadows");
    this.#cascaded.setAll({ options: [0, 0, 0, 0] }).upload(device);
    this.#traced.setAll({ options: [1, 0, 0, 0] }).upload(device);
    const blank = (format: GPUTextureFormat, dimension: GPUTextureViewDimension) =>
      device
        .createTexture({ label: "no shadow input", size: [1, 1, 1], format, usage: GPUTextureUsage.TEXTURE_BINDING })
        .createView({ dimension });
    this.#noMap = blank("r32float", "2d-array");
    this.#noTrace = blank("r8unorm", "2d");
  }

  add(
    graph: RenderGraph,
    world: SceneWorld,
    io: { depth: string; normals: string; map: string | null; traced: string | null; target: string },
  ) {
    graph.createTexture(io.target, { format: "r8unorm", visual: "mask" });
    const source = io.traced ?? io.map;
    graph.addPass({
      name: "Sun shadows",
      reads: [io.depth, io.normals, ...(source ? [source] : [])],
      writes: [io.target],
      run: (ctx) => {
        const depth = ctx.view(io.depth);
        const normals = ctx.view(io.normals);
        const sunMap = io.map && !io.traced ? ctx.view(io.map) : this.#noMap;
        const traced = io.traced ? ctx.view(io.traced) : this.#noTrace;
        const data = io.traced ? this.#traced : this.#cascaded;
        const group = this.#pass.groups.get([depth, normals, sunMap, traced], () =>
          this.#pass.shader.bindGroup("sunShadows", { sunShadows: data, depth, normals, sunMap, traced }),
        );
        this.#pass.draw(
          ctx.encoder,
          [{ view: ctx.view(io.target), format: "r8unorm", clear: [1, 1, 1, 1] }],
          [group, this.frame.group, world.group],
          ctx.timing(),
        );
      },
    });
  }
}

export class LightingPass {
  readonly #pass: PassOf<typeof lightingShader>;
  /** Stands in for the ambient occlusion when it is off. */
  readonly #open: GPUTextureView;

  constructor(
    private readonly device: GPUDevice,
    private readonly frame: FrameConstants,
  ) {
    this.#pass = new FullscreenPass(device, loadShader(device, lightingShader), "deferred lighting");
    const open = device.createTexture({
      label: "no occlusion",
      size: [1, 1],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture({ texture: open }, new Uint8Array([128, 128, 128, 255]), { bytesPerRow: 4 }, [1, 1]);
    this.#open = open.createView();
  }

  /** `io.gtao` is null when ambient occlusion is off. */
  add(
    graph: RenderGraph,
    world: SceneWorld,
    io: GBufferNames & { shadow: string; gtao: string | null; previous: string; target: string },
  ) {
    graph.createTexture(io.target, { format: "rgba16float", visual: "hdr" });
    const occlusion = io.gtao;
    graph.addPass({
      name: "Deferred lighting",
      reads: [
        io.albedo,
        io.normals,
        io.emission,
        io.occlusion,
        io.depth,
        io.shadow,
        io.previous,
        ...(occlusion ? [occlusion] : []),
      ],
      writes: [io.target],
      run: (ctx) => {
        const views = {
          depth: ctx.view(io.depth),
          albedo: ctx.view(io.albedo),
          normals: ctx.view(io.normals),
          emission: ctx.view(io.emission),
          shadow: ctx.view(io.shadow),
          occlusion: occlusion ? ctx.view(occlusion) : this.#open,
          surface: ctx.view(io.occlusion),
          previous: ctx.view(io.previous),
        };
        const group = this.#pass.groups.get(Object.values(views), () =>
          this.#pass.shader.bindGroup("deferredLighting", { ...views, linear: samplers(this.device).linear }),
        );
        this.#pass.draw(
          ctx.encoder,
          [{ view: ctx.view(io.target), format: "rgba16float", clear: [0, 0, 0, 1] }],
          [group, this.frame.group, world.group],
          ctx.timing(),
        );
      },
    });
  }
}
