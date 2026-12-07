import { loadShader } from "skathi:gpu";
import downsampleShader from "./shaders/downsample.slang";
import { FullscreenPass, samplers, type PassOf } from "./fullscreen";
import type { RenderGraph, Timing } from "./graph";

/** Fills mip levels 1.. of a texture, each from the one above, through the 13-tap downsample. */
export class MipChain {
  readonly #pass: PassOf<typeof downsampleShader>;
  readonly #linear: GPUSampler;

  constructor(device: GPUDevice) {
    this.#pass = new FullscreenPass(device, loadShader(device, downsampleShader), "downsample");
    this.#linear = samplers(device).linear;
  }

  /** Records the downsamples of `texture` from level `from` to its last level. */
  encode(
    encoder: GPUCommandEncoder,
    texture: GPUTexture,
    views: (mip: number) => GPUTextureView,
    timing: () => Timing,
    from = 1,
    to = texture.mipLevelCount,
  ) {
    for (let mip = from; mip < to; mip++) {
      const source = views(mip - 1);
      const group = this.#pass.groups.get([source], () =>
        this.#pass.shader.bindGroup("downsample", { source, linear: this.#linear }),
      );
      this.#pass.draw(encoder, [{ view: views(mip), format: texture.format }], [group], timing());
    }
  }
}

/**
 * Colour pyramid: the lit opaque frame copied into level 0 of a mip chain and blurred down level by level,
 * for refraction that reads a sharper or blurrier copy of what is behind a surface.
 */
export class ColorPyramid {
  readonly #chain: MipChain;

  constructor(device: GPUDevice) {
    this.#chain = new MipChain(device);
  }

  add(graph: RenderGraph, io: { source: string; target: string }) {
    graph.addPass({
      name: "Colour pyramid",
      reads: [io.source],
      writes: [io.target],
      run: (ctx) => {
        const target = ctx.texture(io.target);
        ctx.encoder.copyTextureToTexture(
          { texture: ctx.texture(io.source) },
          { texture: target, mipLevel: 0 },
          { width: target.width, height: target.height },
        );
        this.#chain.encode(ctx.encoder, target, (mip) => ctx.view(io.target, mip), ctx.timing);
      },
    });
  }
}
