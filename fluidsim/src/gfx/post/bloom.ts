import { loadShader } from "skathi:gpu";
import prefilterShader from "../shaders/post/bloom-prefilter.slang";
import upsampleShader from "../shaders/post/bloom-upsample.slang";
import { FullscreenPass, samplers, type PassOf } from "../fullscreen";
import type { RenderGraph } from "../graph";
import { MipChain } from "../pyramid";
import type { Volume } from "../volume";

export const BLOOM_LEVELS = 6;

/**
 * Bloom: the light above a threshold, blurred over a pyramid. Down: a Karis-weighted prefilter to half
 * resolution, then 13-tap downsamples. Up: each level tent-filtered onto the one above, mixed by
 * `scatter`. Reads the frame; writes "Bloom down" and "Bloom up" (level 0 of the latter is the bloom).
 */
export class Bloom {
  readonly #prefilter: PassOf<typeof prefilterShader>;
  readonly #upsample: PassOf<typeof upsampleShader>;
  readonly #chain: MipChain;
  readonly #prefilterData = prefilterShader.structs.BloomPrefilter.writer();
  readonly #upsampleData = upsampleShader.structs.BloomUpsample.writer();
  readonly #linear: GPUSampler;

  constructor(private readonly device: GPUDevice) {
    this.#prefilter = new FullscreenPass(device, loadShader(device, prefilterShader), "bloom prefilter");
    this.#upsample = new FullscreenPass(device, loadShader(device, upsampleShader), "bloom upsample");
    this.#chain = new MipChain(device);
    this.#linear = samplers(device).linear;
  }

  add(graph: RenderGraph, io: { source: string; down: string; up: string }, settings: Volume["bloom"]) {
    const format = "rgba16float";
    graph.createTexture(io.down, { format, scale: 0.5, mips: BLOOM_LEVELS, visual: "hdr" });
    graph.createTexture(io.up, { format, scale: 0.5, mips: BLOOM_LEVELS, usage: GPUTextureUsage.COPY_DST, visual: "hdr" });
    this.#prefilterData.setAll({ threshold: settings.threshold, knee: settings.knee }).upload(this.device);
    this.#upsampleData.setAll({ scatter: settings.scatter }).upload(this.device);
    graph.addPass({
      name: "Bloom",
      reads: [io.source],
      writes: [io.down, io.up],
      run: (ctx) => {
        const source = ctx.view(io.source);
        const down = ctx.texture(io.down);
        const levels = down.mipLevelCount;
        const pre = this.#prefilter.groups.get([source], () =>
          this.#prefilter.shader.bindGroup("bloomPrefilter", {
            bloomPrefilter: this.#prefilterData,
            source,
            linear: this.#linear,
          }),
        );
        this.#prefilter.draw(ctx.encoder, [{ view: ctx.view(io.down, 0), format }], [pre], ctx.timing());
        this.#chain.encode(ctx.encoder, down, (mip) => ctx.view(io.down, mip), ctx.timing);
        const last = levels - 1;
        const up = ctx.texture(io.up);
        ctx.encoder.copyTextureToTexture(
          { texture: down, mipLevel: last },
          { texture: up, mipLevel: last },
          { width: Math.max(1, down.width >> last), height: Math.max(1, down.height >> last) },
        );
        for (let mip = last - 1; mip >= 0; mip--) {
          const smaller = ctx.view(io.up, mip + 1);
          const current = ctx.view(io.down, mip);
          const group = this.#upsample.groups.get([smaller, current], () =>
            this.#upsample.shader.bindGroup("bloomUpsample", {
              bloomUpsample: this.#upsampleData,
              smaller,
              current,
              linear: this.#linear,
            }),
          );
          this.#upsample.draw(ctx.encoder, [{ view: ctx.view(io.up, mip), format }], [group], ctx.timing());
        }
      },
    });
  }
}
