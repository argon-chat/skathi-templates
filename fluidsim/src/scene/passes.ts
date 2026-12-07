// The opaque scenery's passes, in frame order: G-buffer (ray-marched, with depth), props (rasterized
// into the same G-buffer), sun shadows, deferred lighting. Each reads and writes graph textures by name;
// see the shader of each for why it sits where it does.

import { loadShader, type LoadedShader } from "skathi:gpu";
import gbufferShader from "./shaders/gbuffer.slang";
import lightingShader from "./shaders/lighting.slang";
import propsShader from "./shaders/props.slang";
import shadowShader from "./shaders/shadows.slang";
import type { FrameConstants } from "../gfx/frame";
import { FullscreenPass, type PassOf } from "../gfx/fullscreen";
import type { RenderGraph } from "../gfx/graph";
import { buildPropMesh, PROP_KINDS, scatterProps, type PropInstances, type PropMesh } from "./props";
import type { SceneSpec } from "./spec";
import type { SceneWorld } from "./world";

export interface GBufferNames {
  albedo: string;
  normals: string;
  emission: string;
  depth: string;
}

export class GBufferPass {
  readonly #pass: PassOf<typeof gbufferShader>;

  constructor(
    device: GPUDevice,
    private readonly frame: FrameConstants,
  ) {
    const shader = loadShader(device, gbufferShader);
    this.#pass = new FullscreenPass(device, shader, "g-buffer", {
      vertex: { module: shader.module, entryPoint: "cover" },
      fragment: { module: shader.module, entryPoint: "gbuffer" },
    });
  }

  add(graph: RenderGraph, world: SceneWorld, out: GBufferNames) {
    graph.createTexture(out.albedo, { format: "rgba8unorm", visual: "color" });
    graph.createTexture(out.normals, { format: "rgba16float", visual: "normal" });
    graph.createTexture(out.emission, { format: "rgba16float", visual: "hdr" });
    graph.createTexture(out.depth, { format: "depth32float", visual: "depth" });
    graph.addPass({
      name: "G-buffer (scenery)",
      reads: [],
      writes: [out.albedo, out.normals, out.emission, out.depth],
      run: (ctx) => {
        this.#pass.draw(
          ctx.encoder,
          [
            { view: ctx.view(out.albedo), format: "rgba8unorm" },
            { view: ctx.view(out.normals), format: "rgba16float" },
            { view: ctx.view(out.emission), format: "rgba16float" },
          ],
          [this.frame.group, world.group],
          ctx.timing(),
          { view: ctx.view(out.depth), format: "depth32float", write: true, compare: "always" },
        );
      },
    });
  }
}

/** Texels on a side of the sun's shadow map: about a centimetre each over its 22 m. */
const SHADOW_MAP_SIZE = 2048;

interface PropInstanceSet {
  spec: SceneSpec;
  buffer: GPUBuffer;
  group: GPUBindGroup;
  ranges: PropInstances["ranges"];
}

/** Scenery props drawn into the G-buffer after the marched scenery, with a depth test against it. */
export class PropsPass {
  readonly #shader: LoadedShader<typeof propsShader>;
  readonly #pipeline: GPURenderPipeline;
  readonly #shadowPipeline: GPURenderPipeline;
  readonly #mesh: PropMesh;
  readonly #vertices: GPUBuffer;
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
        targets: [{ format: "rgba8unorm" }, { format: "rgba16float" }, { format: "rgba16float" }],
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
    const scattered = scatterProps(spec.props, spec.shape.seed);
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

  #draw(pass: GPURenderPassEncoder, pipeline: GPURenderPipeline, world: SceneWorld, instances: PropInstanceSet) {
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.frame.group);
    pass.setBindGroup(1, world.group);
    pass.setBindGroup(2, instances.group);
    for (const kind of PROP_KINDS) {
      const mesh = this.#mesh.ranges[kind];
      const inst = instances.ranges[kind];
      if (inst.count > 0) pass.draw(mesh.count, inst.count, mesh.first, inst.first);
    }
  }

  add(graph: RenderGraph, world: SceneWorld, out: GBufferNames) {
    const instances = this.#instancesFor(world.spec);
    if (PROP_KINDS.every((k) => instances.ranges[k].count === 0)) return;
    graph.addPass({
      name: "Props",
      reads: [],
      writes: [out.albedo, out.normals, out.emission, out.depth],
      run: (ctx) => {
        const pass = ctx.encoder.beginRenderPass({
          label: "props",
          colorAttachments: [out.albedo, out.normals, out.emission].map((name) => ({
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
   * The sun's shadow map of the props: their depth seen from the sun over `SHADOW_MAP`'s box, which the
   * shadow pass compares against. The ray-marched scenery is not in it; its shadows are traced.
   */
  addShadowMap(graph: RenderGraph, world: SceneWorld, target: string) {
    graph.createTexture(target, {
      format: "depth32float",
      width: SHADOW_MAP_SIZE,
      height: SHADOW_MAP_SIZE,
      visual: "depth",
    });
    const instances = this.#instancesFor(world.spec);
    graph.addPass({
      name: "Sun shadow map (props)",
      reads: [],
      writes: [target],
      run: (ctx) => {
        const pass = ctx.encoder.beginRenderPass({
          label: "props shadow map",
          colorAttachments: [],
          depthStencilAttachment: {
            view: ctx.view(target),
            depthClearValue: 1,
            depthLoadOp: "clear",
            depthStoreOp: "store",
          },
          ...ctx.timing(),
        });
        this.#draw(pass, this.#shadowPipeline, world, instances);
        pass.end();
      },
    });
  }

  destroy() {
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
    device: GPUDevice,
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

  /** `io.occlusion` is null when ambient occlusion is off. */
  add(
    graph: RenderGraph,
    world: SceneWorld,
    io: GBufferNames & { shadow: string; occlusion: string | null; target: string },
  ) {
    graph.createTexture(io.target, { format: "rgba16float", visual: "hdr" });
    const occlusion = io.occlusion;
    graph.addPass({
      name: "Deferred lighting",
      reads: [io.albedo, io.normals, io.emission, io.depth, io.shadow, ...(occlusion ? [occlusion] : [])],
      writes: [io.target],
      run: (ctx) => {
        const views = {
          depth: ctx.view(io.depth),
          albedo: ctx.view(io.albedo),
          normals: ctx.view(io.normals),
          emission: ctx.view(io.emission),
          shadow: ctx.view(io.shadow),
          occlusion: occlusion ? ctx.view(occlusion) : this.#open,
        };
        const group = this.#pass.groups.get(Object.values(views), () =>
          this.#pass.shader.bindGroup("deferredLighting", views),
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
