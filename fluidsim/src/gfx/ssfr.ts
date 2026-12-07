// Screen-space fluid rendering (van der Laan et al. 2009, with the narrow-range filter of Truong and
// Yuksel 2018). From a buffer of particle splats it renders three textures a surface shader reads: the
// nearest fluid depth, smoothed into one surface, and the fluid's thickness and what it carries.

import { loadShader, type LoadedShader } from "skathi:gpu";
import depthShader from "./shaders/ssfr/depth.slang";
import filterShader from "./shaders/ssfr/filter.slang";
import thicknessShader from "./shaders/ssfr/thickness.slang";
import type { FrameConstants } from "./frame";
import { ADDITIVE, BindGroupCache, FullscreenPass, type PassOf } from "./fullscreen";
import type { RenderGraph } from "./graph";

export interface SplatSource {
  /** `Splat` structs: world position and radius, then foam, temperature, speed and density. */
  buffer: GPUBuffer;
  count: number;
}

export interface SurfaceSettings {
  /** Drawn sphere radius over the splat's radius. */
  radiusScale: number;
  /** Thickness one splat adds, as a fraction of its diameter. */
  thicknessScale: number;
  /** Density over rest density below which a particle counts as spray. */
  sprayDensity: number;
  /** Smoothing radius in metres. */
  smoothing: number;
  /** How far in depth a smoothing tap may be from its centre and still count, in metres. */
  range: number;
  /** Smoothing iterations (each one a horizontal and a vertical pass). */
  iterations: number;
  /** Vertical field of view, radians. */
  fovY: number;
}

export class ScreenSpaceFluid {
  readonly #depthPipeline: GPURenderPipeline;
  readonly #thicknessPipeline: GPURenderPipeline;
  readonly #depthShader: LoadedShader<typeof depthShader>;
  readonly #thicknessShader: LoadedShader<typeof thicknessShader>;
  readonly #filter: PassOf<typeof filterShader>;
  readonly params = depthShader.structs.SplatParams.writer();
  /** Horizontal and vertical, each without and with the plane fit. */
  readonly #filterData = [0, 1, 2, 3].map(() => filterShader.structs.NarrowRangeFilter.writer());
  readonly #groups = new BindGroupCache();

  constructor(
    private readonly device: GPUDevice,
    private readonly frame: FrameConstants,
  ) {
    this.#depthShader = loadShader(device, depthShader);
    this.#thicknessShader = loadShader(device, thicknessShader);
    this.#depthPipeline = device.createRenderPipeline({
      label: "fluid depth",
      layout: this.#depthShader.pipelineLayout,
      vertex: { module: this.#depthShader.module, entryPoint: "splatDepthVertex" },
      fragment: {
        module: this.#depthShader.module,
        entryPoint: "splatDepthFragment",
        targets: [{ format: "r32float" }],
      },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "less" },
    });
    this.#thicknessPipeline = device.createRenderPipeline({
      label: "fluid thickness",
      layout: this.#thicknessShader.pipelineLayout,
      vertex: { module: this.#thicknessShader.module, entryPoint: "splatThicknessVertex" },
      fragment: {
        module: this.#thicknessShader.module,
        entryPoint: "splatThicknessFragment",
        targets: [
          { format: "rgba16float", blend: ADDITIVE },
          { format: "rgba16float", blend: ADDITIVE },
        ],
      },
    });
    this.#filter = new FullscreenPass(device, loadShader(device, filterShader), "fluid smoothing");
  }

  /**
   * Adds the fluid depth, thickness and smoothing passes. Writes `io.depth` (smoothed linear distance,
   * full resolution) and `io.thickness` (full resolution).
   */
  add(
    graph: RenderGraph,
    io: { sceneDepth: string; depth: string; thickness: string; flow: string },
    splats: SplatSource,
    s: SurfaceSettings,
  ) {
    const raw = `${io.depth} (raw)`;
    const scratch = `${io.depth} (scratch)`;
    const zbuffer = `${io.depth} (z)`;
    graph.createTexture(raw, { format: "r32float", visual: "linear-depth" });
    graph.createTexture(scratch, { format: "r32float" });
    graph.createTexture(zbuffer, { format: "depth32float" });
    graph.createTexture(io.depth, { format: "r32float", visual: "linear-depth" });
    graph.createTexture(io.thickness, { format: "rgba16float", visual: "scalar" });
    graph.createTexture(io.flow, { format: "rgba16float", visual: "hdr" });
    const w = graph.width;
    const h = graph.height;
    const size = [s.radiusScale, s.thicknessScale, s.sprayDensity, 0];
    this.params.setAll({ size, target: [w, h, 1 / w, 1 / h] }).upload(this.device);
    const pixelsPerMetre = h / (2 * Math.tan(s.fovY / 2));
    this.#filterData.forEach((data, i) => {
      data
        .setAll({
          direction: i % 2 === 0 ? [1, 0] : [0, 1],
          worldRadius: s.smoothing * pixelsPerMetre,
          maxRadius: 28,
          range: s.range,
          fitPlane: i >= 2 ? 1 : 0,
        })
        .upload(this.device);
    });
    const depthGroups = this.#groups.get([this.#depthShader, splats.buffer], () =>
      this.#depthShader.bindGroup("fluid", { splats: splats.buffer, params: this.params }),
    );
    const thicknessGroups = this.#groups.get([this.#thicknessShader, splats.buffer], () =>
      this.#thicknessShader.bindGroup("fluid", { splats: splats.buffer, params: this.params }),
    );

    graph.addPass({
      name: "Fluid depth",
      reads: [io.sceneDepth],
      writes: [raw, zbuffer],
      run: (ctx) => {
        const sceneDepth = ctx.view(io.sceneDepth);
        const pass = ctx.encoder.beginRenderPass({
          label: "fluid depth",
          colorAttachments: [{ view: ctx.view(raw), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }],
          depthStencilAttachment: {
            view: ctx.view(zbuffer),
            depthLoadOp: "clear",
            depthStoreOp: "store",
            depthClearValue: 1,
          },
          ...ctx.timing(),
        });
        pass.setPipeline(this.#depthPipeline);
        pass.setBindGroup(0, this.frame.group);
        pass.setBindGroup(1, depthGroups);
        pass.setBindGroup(
          2,
          this.#groups.get([this.#depthShader, sceneDepth], () =>
            this.#depthShader.bindGroup("occluder", { sceneDepth }),
          ),
        );
        if (splats.count > 0) pass.draw(6, splats.count);
        pass.end();
      },
    });

    graph.addPass({
      name: "Fluid thickness",
      reads: [io.sceneDepth],
      writes: [io.thickness, io.flow],
      run: (ctx) => {
        const sceneDepth = ctx.view(io.sceneDepth);
        const pass = ctx.encoder.beginRenderPass({
          label: "fluid thickness",
          colorAttachments: [
            { view: ctx.view(io.thickness), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] },
            { view: ctx.view(io.flow), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] },
          ],
          ...ctx.timing(),
        });
        pass.setPipeline(this.#thicknessPipeline);
        pass.setBindGroup(0, this.frame.group);
        pass.setBindGroup(1, thicknessGroups);
        pass.setBindGroup(
          2,
          this.#groups.get([this.#thicknessShader, sceneDepth], () =>
            this.#thicknessShader.bindGroup("occluder", { sceneDepth }),
          ),
        );
        if (splats.count > 0) pass.draw(6, splats.count);
        pass.end();
      },
    });

    graph.addPass({
      name: "Fluid smoothing",
      reads: [raw],
      writes: [scratch, io.depth],
      run: (ctx) => {
        let from = ctx.view(raw);
        for (let i = 0; i < Math.max(1, s.iterations); i++) {
          for (const axis of [0, 1] as const) {
            const to = axis === 0 ? ctx.view(scratch) : ctx.view(io.depth);
            const source = from;
            const variant = axis + (i > 0 ? 2 : 0);
            const data = this.#filterData[variant]!;
            const group = this.#filter.groups.get([source, variant], () =>
              this.#filter.shader.bindGroup("narrowRangeFilter", { narrowRangeFilter: data, source }),
            );
            this.#filter.draw(ctx.encoder, [{ view: to, format: "r32float" }], [group], ctx.timing());
            from = to;
          }
        }
      },
    });
  }
}
