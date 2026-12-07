// The opaque scenery's passes, in frame order: G-buffer (the baked meshes, then props, then the open sea
// and obstacles, all into one G-buffer and depth), sun shadow map, sun shadows, deferred lighting. Each
// reads and writes graph textures by name; see the shader of each for why it sits where it does.

import { loadShader, type LoadedShader } from "skathi:gpu";
import openSeaShader from "./shaders/open-sea.slang";
import lightingShader from "./shaders/lighting.slang";
import propsShader from "./shaders/props.slang";
import sceneryShader from "./shaders/scenery.slang";
import shadowShader from "./shaders/shadows.slang";
import { CASCADE_COUNT } from "../gfx/cascades";
import { SHADOW_CASCADES, type FrameConstants } from "../gfx/frame";
import { boxInFrustum, frustumPlanes } from "../gfx/math";
import { FullscreenPass, samplers, type PassOf } from "../gfx/fullscreen";
import type { RenderGraph } from "../gfx/graph";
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

/** The baked meshes of the land and rocks, culled by chunk against the view: the first opaque pass. */
export class SceneryPass {
  readonly #pipeline: GPURenderPipeline;
  readonly #depthPipeline: GPURenderPipeline;
  readonly #shadowPipeline: GPURenderPipeline;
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


interface PropInstanceSet {
  spec: SceneSpec;
  buffer: GPUBuffer;
  group: GPUBindGroup;
  ranges: PropInstances["ranges"];
}

/** Scenery props drawn into the G-buffer after the scenery meshes, with a depth test against them. */
export class PropsPass {
  readonly #shader: LoadedShader<typeof propsShader>;
  readonly #pipeline: GPURenderPipeline;
  readonly #shadowPipeline: GPURenderPipeline;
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
    const scattered = scatterProps(spec.props, spec.terrain.seed);
    const buffer = this.device.createBuffer({
      label: "prop instances",
      size: Math.max(48, scattered.data.byteLength),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    if (scattered.data.byteLength > 0) this.device.queue.writeBuffer(buffer, 0, scattered.data);
    const group = this.#shader.bindGroup("props", { vertices: this.#vertices, instances: buffer });
    this.#instances = { spec, buffer, group, ranges: scattered.ranges };
    return this.#instances;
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
            ...(cascade === 0 ? ctx.timing() : {}),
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
  }
}

export class ShadowPass {
  readonly #pass: PassOf<typeof shadowShader>;

  constructor(
    device: GPUDevice,
    private readonly frame: FrameConstants,
  ) {
    this.#pass = new FullscreenPass(device, loadShader(device, shadowShader), "sun shadows");
  }

  add(graph: RenderGraph, world: SceneWorld, io: { depth: string; normals: string; map: string; target: string }) {
    graph.createTexture(io.target, { format: "r8unorm", visual: "mask" });
    graph.addPass({
      name: "Sun shadows",
      reads: [io.depth, io.normals, io.map],
      writes: [io.target],
      run: (ctx) => {
        const depth = ctx.view(io.depth);
        const normals = ctx.view(io.normals);
        const sunMap = ctx.view(io.map);
        const group = this.#pass.groups.get([depth, normals, sunMap], () =>
          this.#pass.shader.bindGroup("sunShadows", { depth, normals, sunMap }),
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
