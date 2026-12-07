import { loadShader } from "skathi:gpu";
import uberShader from "../shaders/post/uber.slang";
import { FullscreenPass, samplers, type PassOf } from "../fullscreen";
import type { RenderGraph } from "../graph";
import { TONEMAPPERS, type Volume } from "../volume";

/**
 * Uber post: lens effects, bloom, colour grading, vignette and tonemapping in one pass, from scene light
 * to display light. Effects that are off read a black texture and cost one fetch.
 */
export class UberPost {
  readonly #pass: PassOf<typeof uberShader>;
  readonly #data = uberShader.structs.Uber.writer();
  readonly #linear: GPUSampler;
  readonly #black: GPUTextureView;

  constructor(private readonly device: GPUDevice) {
    this.#pass = new FullscreenPass(device, loadShader(device, uberShader), "uber post");
    this.#linear = samplers(device).linear;
    const black = device.createTexture({
      label: "black",
      size: { width: 1, height: 1 },
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    this.#black = black.createView();
  }

  add(
    graph: RenderGraph,
    io: { source: string; bloom: string | null; flare: string | null; rays: string | null; target: string },
    volume: Volume,
    hdr: { on: boolean; peak: number },
  ) {
    const b = volume.bloom;
    const grade = volume.colorAdjustments;
    const lgg = volume.liftGammaGain;
    const v = volume.vignette;
    this.#data
      .setAll({
        bloomTint: [...b.tint.map((c) => c * b.intensity), volume.lensFlare.intensity],
        effects: [
          volume.chromaticAberration.enabled ? volume.chromaticAberration.intensity : 0,
          volume.godRays.intensity,
          v.enabled ? v.intensity : 0,
          v.smoothness,
        ],
        vignette: [...v.color, grade.postExposure],
        grade: [grade.contrast, grade.saturation, grade.temperature, grade.tint],
        filter: [...grade.colorFilter, TONEMAPPERS.indexOf(volume.tonemapping.mode)],
        lift: [...lgg.lift, 0],
        gamma: [...lgg.gamma, 0],
        gain: [...lgg.gain, 0],
        output: [hdr.on ? 1 : 0, hdr.peak, graph.width / graph.height, 0],
      })
      .upload(this.device);
    graph.createTexture(io.target, { format: "rgba16float", visual: "color" });
    const optional = [io.bloom, io.flare, io.rays].filter((n): n is string => n !== null);
    graph.addPass({
      name: "Uber post",
      reads: [io.source, ...optional],
      writes: [io.target],
      run: (ctx) => {
        const source = ctx.view(io.source);
        const bloom = io.bloom ? ctx.view(io.bloom) : this.#black;
        const flare = io.flare ? ctx.view(io.flare) : this.#black;
        const rays = io.rays ? ctx.view(io.rays) : this.#black;
        const group = this.#pass.groups.get([source, bloom, flare, rays], () =>
          this.#pass.shader.bindGroup("uber", { uber: this.#data, source, bloom, flare, rays, linear: this.#linear }),
        );
        this.#pass.draw(ctx.encoder, [{ view: ctx.view(io.target), format: "rgba16float" }], [group], ctx.timing());
      },
    });
  }
}
