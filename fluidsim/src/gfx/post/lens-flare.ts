import { loadShader } from "skathi:gpu";
import flareShader from "../shaders/post/lens-flare.slang";
import { FullscreenPass, samplers, type PassOf } from "../fullscreen";
import type { RenderGraph } from "../graph";
import type { Volume } from "../volume";

/** Lens flare: ghosts and a halo from a small level of the bloom pyramid, at quarter resolution. */
export class LensFlare {
  readonly #pass: PassOf<typeof flareShader>;
  readonly #data = flareShader.structs.LensFlare.writer();
  readonly #linear: GPUSampler;

  constructor(private readonly device: GPUDevice) {
    this.#pass = new FullscreenPass(device, loadShader(device, flareShader), "lens flare");
    this.#linear = samplers(device).linear;
  }

  add(graph: RenderGraph, io: { bloom: string; level: number; target: string }, settings: Volume["lensFlare"]) {
    graph.createTexture(io.target, { format: "rgba16float", scale: 0.25, visual: "hdr" });
    this.#data
      .set("ghosts", [Math.round(settings.ghosts), settings.spacing, settings.halo, settings.chromatic])
      .upload(this.device);
    graph.addPass({
      name: "Lens flare",
      reads: [io.bloom],
      writes: [io.target],
      run: (ctx) => {
        const source = ctx.view(io.bloom, io.level);
        const group = this.#pass.groups.get([source], () =>
          this.#pass.shader.bindGroup("lensFlare", { lensFlare: this.#data, source, linear: this.#linear }),
        );
        this.#pass.draw(ctx.encoder, [{ view: ctx.view(io.target), format: "rgba16float" }], [group], ctx.timing());
      },
    });
  }
}
