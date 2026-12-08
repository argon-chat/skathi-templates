// The fluid's passes after screen-space fluid rendering has made its depth and thickness: the surface
// (the refractive transparent of the frame), spray and embers, whitewater, and the pointer pick the next
// frame's tools read.

import { loadShader, readBuffer, type LoadedShader } from "skathi:gpu";
import compositeShader from "./shaders/composite.slang";
import pickShader from "./shaders/pick.slang";
import sprayShader from "./shaders/spray.slang";
import whitewaterShader from "./shaders/whitewater.slang";
import type { FrameConstants } from "../gfx/frame";
import { ADDITIVE, ALPHA_OVER, BindGroupCache, FullscreenPass, samplers, type PassOf } from "../gfx/fullscreen";
import type { PassContext, RenderGraph } from "../gfx/graph";
import type { ScreenSpaceFluid } from "../gfx/ssfr";
import type { SceneWorld } from "../scene/world";

export class FluidSurfacePass {
  readonly #pass: PassOf<typeof compositeShader>;
  readonly #data = compositeShader.structs.Surface.writer();
  /** Stands in for the ray-traced reflection hits when there are none. */
  readonly #noHits: GPUTextureView;

  constructor(
    private readonly device: GPUDevice,
    private readonly frame: FrameConstants,
  ) {
    const shader = loadShader(device, compositeShader);
    this.#pass = new FullscreenPass(device, shader, "fluid surface", {
      vertex: { module: shader.module, entryPoint: "cover" },
      fragment: { module: shader.module, entryPoint: "shadeSurface" },
    });
    this.#noHits = device
      .createTexture({ label: "no reflection hits", size: [1, 1], format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING })
      .createView();
  }

  add(
    graph: RenderGraph,
    world: SceneWorld,
    io: {
      depth: string;
      thickness: string;
      flow: string;
      pyramid: string;
      sceneDepth: string;
      /** The ray-traced reflection hits, or null for screen-space reflections. */
      tracedHits: string | null;
      target: string;
      medium: GPUBuffer;
    },
    options: { reflections: number; refraction: number },
  ) {
    const hits = io.tracedHits;
    this.#data
      .set("options", [graph.info(io.pyramid).mips, options.refraction, options.reflections, hits ? 1 : 0])
      .upload(this.device);
    graph.addPass({
      name: "Fluid surface",
      reads: [io.depth, io.thickness, io.flow, io.pyramid, io.sceneDepth, ...(hits ? [hits] : [])],
      writes: [io.target],
      run: (ctx) => {
        const views = {
          fluidDepth: ctx.view(io.depth),
          thickness: ctx.view(io.thickness),
          flow: ctx.view(io.flow),
          pyramid: ctx.view(io.pyramid),
          sceneDepth: ctx.view(io.sceneDepth),
          tracedHits: hits ? ctx.view(hits) : this.#noHits,
        };
        const group = this.#pass.groups.get([...Object.values(views), io.medium], () =>
          this.#pass.shader.bindGroup("surface", {
            surface: this.#data,
            ...views,
            medium: { buffer: io.medium, offset: 0, size: 16 },
            linear: samplers(this.device).linear,
          }),
        );
        this.#pass.draw(
          ctx.encoder,
          [{ view: ctx.view(io.target), format: "rgba16float", load: true, blend: ALPHA_OVER }],
          [this.frame.group, world.group, group],
          ctx.timing(),
        );
      },
    });
  }
}

export class SprayPass {
  readonly #shader: LoadedShader<typeof sprayShader>;
  readonly #pipeline: GPURenderPipeline;
  readonly #groups = new BindGroupCache();

  constructor(
    device: GPUDevice,
    private readonly frame: FrameConstants,
  ) {
    this.#shader = loadShader(device, sprayShader);
    this.#pipeline = device.createRenderPipeline({
      label: "spray",
      layout: this.#shader.pipelineLayout,
      vertex: { module: this.#shader.module, entryPoint: "sprayVertex" },
      fragment: {
        module: this.#shader.module,
        entryPoint: "sprayFragment",
        targets: [{ format: "rgba16float", blend: ALPHA_OVER }],
      },
    });
  }

  add(
    graph: RenderGraph,
    world: SceneWorld,
    ssfr: ScreenSpaceFluid,
    splats: { buffer: GPUBuffer; count: number },
    io: { sceneDepth: string; target: string },
  ) {
    graph.addPass({
      name: "Spray and embers",
      reads: [io.sceneDepth],
      writes: [io.target],
      run: (ctx) => {
        const sceneDepth = ctx.view(io.sceneDepth);
        const fluid = this.#groups.get([splats.buffer], () =>
          this.#shader.bindGroup("fluid", { splats: splats.buffer, params: ssfr.params }),
        );
        const occluder = this.#groups.get([sceneDepth], () => this.#shader.bindGroup("occluder", { sceneDepth }));
        const pass = ctx.encoder.beginRenderPass({
          label: "spray",
          colorAttachments: [{ view: ctx.view(io.target), loadOp: "load", storeOp: "store" }],
          ...ctx.timing(),
        });
        pass.setPipeline(this.#pipeline);
        pass.setBindGroup(0, this.frame.group);
        pass.setBindGroup(1, world.group);
        pass.setBindGroup(2, fluid);
        pass.setBindGroup(3, occluder);
        if (splats.count > 0) pass.draw(6, splats.count);
        pass.end();
      },
    });
  }
}

type WhitewaterParams = ReturnType<typeof whitewaterShader.structs.WhitewaterParams.writer>;

/** Whitewater: foam into the fluid's thickness before the surface, spray and bubbles over the frame after it. */
export class WhitewaterPass {
  readonly #shader: LoadedShader<typeof whitewaterShader>;
  readonly #foam: GPURenderPipeline;
  readonly #spray: GPURenderPipeline;
  readonly #foamParams = whitewaterShader.structs.WhitewaterParams.writer();
  readonly #sprayParams = whitewaterShader.structs.WhitewaterParams.writer();
  readonly #groups = new BindGroupCache();

  constructor(
    private readonly device: GPUDevice,
    private readonly frame: FrameConstants,
  ) {
    this.#shader = loadShader(device, whitewaterShader);
    const pipeline = (label: string, stage: "foam" | "spray", blend: GPUBlendState) =>
      device.createRenderPipeline({
        label,
        layout: this.#shader.pipelineLayout,
        vertex: { module: this.#shader.module, entryPoint: `${stage}Vertex` },
        fragment: {
          module: this.#shader.module,
          entryPoint: `${stage}Fragment`,
          targets: [{ format: "rgba16float", blend }],
        },
      });
    this.#foam = pipeline("whitewater foam", "foam", ADDITIVE);
    this.#spray = pipeline("whitewater spray", "spray", ALPHA_OVER);
  }

  #draw(
    ctx: PassContext,
    pipeline: GPURenderPipeline,
    params: GPUBindGroup,
    world: SceneWorld,
    target: string,
    count: number,
  ) {
    const pass = ctx.encoder.beginRenderPass({
      label: "whitewater",
      colorAttachments: [{ view: ctx.view(target), loadOp: "load", storeOp: "store" }],
      ...ctx.timing(),
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.frame.group);
    pass.setBindGroup(1, world.group);
    pass.setBindGroup(2, params);
    pass.draw(6, count);
    pass.end();
  }

  #group(
    ctx: PassContext,
    particles: GPUBuffer,
    params: WhitewaterParams,
    io: { sceneDepth: string; fluidDepth: string },
  ) {
    const sceneDepth = ctx.view(io.sceneDepth);
    const fluidDepth = ctx.view(io.fluidDepth);
    return this.#groups.get([particles, params, sceneDepth, fluidDepth], () =>
      this.#shader.bindGroup("whitewater", { particles, params, sceneDepth, fluidDepth }),
    );
  }

  /** Foam patches into `io.thickness`: between the fluid's smoothing and its surface. */
  addFoam(
    graph: RenderGraph,
    world: SceneWorld,
    particles: { buffer: GPUBuffer; count: number },
    io: { sceneDepth: string; fluidDepth: string; thickness: string },
  ) {
    const t = graph.info(io.thickness);
    this.#foamParams
      .setAll({ shape: [0.0, 0.16, 0.2, 0], target: [t.width, t.height, 1 / t.width, 1 / t.height] })
      .upload(this.device);
    graph.addPass({
      name: "Whitewater foam",
      reads: [io.sceneDepth, io.fluidDepth],
      writes: [io.thickness],
      run: (ctx) =>
        this.#draw(
          ctx,
          this.#foam,
          this.#group(ctx, particles.buffer, this.#foamParams, io),
          world,
          io.thickness,
          particles.count,
        ),
    });
  }

  /** Spray and bubbles over the lit frame, after the fluid surface. */
  addSpray(
    graph: RenderGraph,
    world: SceneWorld,
    particles: { buffer: GPUBuffer; count: number },
    io: { sceneDepth: string; fluidDepth: string; target: string },
  ) {
    this.#sprayParams
      .setAll({ shape: [0.03, 0, 0, 0], target: [graph.width, graph.height, 1 / graph.width, 1 / graph.height] })
      .upload(this.device);
    graph.addPass({
      name: "Whitewater spray",
      reads: [io.sceneDepth, io.fluidDepth],
      writes: [io.target],
      run: (ctx) =>
        this.#draw(
          ctx,
          this.#spray,
          this.#group(ctx, particles.buffer, this.#sprayParams, io),
          world,
          io.target,
          particles.count,
        ),
    });
  }
}

/** The pointer pick: one thread that reads depth under the pointer and writes the pick buffer. */
export class PickPass {
  readonly #shader: LoadedShader<typeof pickShader>;
  readonly #pipeline: GPUComputePipeline;
  readonly #data = pickShader.structs.Pick.writer();
  readonly #groups = new BindGroupCache();
  /** [0] the camera's medium, [1] the pointer hit, [2] its motion: what the simulation's tools read. */
  readonly buffer: GPUBuffer;

  constructor(
    private readonly device: GPUDevice,
    private readonly frame: FrameConstants,
  ) {
    this.#shader = loadShader(device, pickShader);
    this.#pipeline = device.createComputePipeline({
      label: "pick",
      layout: this.#shader.pipelineLayout,
      compute: this.#shader.compute,
    });
    this.buffer = device.createBuffer({
      label: "pick",
      size: 64,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
  }

  /** The world point under the pointer as of the last frame, null over the sky. */
  async hit(device: GPUDevice): Promise<[number, number, number] | null> {
    const v = new Float32Array(await readBuffer(device, this.buffer, 16, 16));
    return (v[3] ?? 0) > 0.5 ? [v[0]!, v[1]!, v[2]!] : null;
  }

  add(
    graph: RenderGraph,
    world: SceneWorld,
    io: { sceneDepth: string; fluidDepth: string },
    pointer: { x: number; y: number; lastX: number; lastY: number; over: boolean },
  ) {
    this.#data
      .setAll({ cursor: [pointer.x, pointer.y, pointer.lastX, pointer.lastY], state: [pointer.over ? 1 : 0, 0, 0, 0] })
      .upload(this.device);
    graph.addPass({
      name: "Pick",
      reads: [io.sceneDepth, io.fluidDepth],
      writes: [],
      output: true,
      run: (ctx) => {
        const sceneDepth = ctx.view(io.sceneDepth);
        const fluidDepth = ctx.view(io.fluidDepth);
        const group = this.#groups.get([sceneDepth, fluidDepth], () =>
          this.#shader.bindGroup("pick", { pick: this.#data, sceneDepth, fluidDepth, result: this.buffer }),
        );
        const pass = ctx.encoder.beginComputePass({ label: "pick", ...ctx.timing() });
        pass.setPipeline(this.#pipeline);
        pass.setBindGroup(0, group);
        pass.setBindGroup(1, this.frame.group);
        pass.setBindGroup(2, world.group);
        pass.dispatchWorkgroups(1);
        pass.end();
      },
    });
  }
}
