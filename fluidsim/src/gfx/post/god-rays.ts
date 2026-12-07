import { loadShader } from "skathi:gpu";
import maskShader from "../shaders/post/godrays.slang";
import blurShader from "../shaders/post/godrays-blur.slang";
import { FullscreenPass, samplers, type PassOf } from "../fullscreen";
import type { RenderGraph } from "../graph";
import type { Volume } from "../volume";

/** God rays: bright sky around the sun, smeared towards it at half resolution. */
export class GodRays {
  readonly #mask: PassOf<typeof maskShader>;
  readonly #blur: PassOf<typeof blurShader>;
  readonly #maskData = maskShader.structs.GodRayMask.writer();
  readonly #blurData = [blurShader.structs.GodRayBlur.writer(), blurShader.structs.GodRayBlur.writer()];
  readonly #linear: GPUSampler;

  constructor(private readonly device: GPUDevice) {
    this.#mask = new FullscreenPass(device, loadShader(device, maskShader), "god ray mask");
    this.#blur = new FullscreenPass(device, loadShader(device, blurShader), "god ray blur");
    this.#linear = samplers(device).linear;
  }

  /** `sun` is the sun's position on screen (uv); the pass is skipped when it is behind the camera. */
  add(
    graph: RenderGraph,
    io: { source: string; depth: string; target: string },
    settings: Volume["godRays"],
    sun: { uv: [number, number]; visible: boolean },
    aspect: number,
  ) {
    const format = "rgba16float";
    const scratch = `${io.target} mask`;
    graph.createTexture(scratch, { format, scale: 0.5 });
    graph.createTexture(io.target, { format, scale: 0.5, visual: "hdr" });
    this.#maskData.set("sun", [...sun.uv, settings.threshold, aspect]).upload(this.device);
    this.#blurData[0]!.set("sun", [...sun.uv, settings.length, settings.decay]).upload(this.device);
    this.#blurData[1]!.set("sun", [...sun.uv, settings.length * 0.25, settings.decay]).upload(this.device);
    graph.addPass({
      name: "God rays",
      reads: [io.source, io.depth],
      writes: [scratch, io.target],
      run: (ctx) => {
        const source = ctx.view(io.source);
        const depth = ctx.view(io.depth);
        const maskGroup = this.#mask.groups.get([source, depth], () =>
          this.#mask.shader.bindGroup("godRayMask", {
            godRayMask: this.#maskData,
            source,
            depth,
            linear: this.#linear,
          }),
        );
        const a = ctx.view(scratch);
        const b = ctx.view(io.target);
        this.#mask.draw(ctx.encoder, [{ view: a, format, clear: [0, 0, 0, 0] }], [maskGroup], ctx.timing());
        const steps: [GPUTextureView, GPUTextureView, number][] = [
          [a, b, 0],
          [b, a, 1],
        ];
        for (const [from, to, i] of steps) {
          const data = this.#blurData[i]!;
          const group = this.#blur.groups.get([from, i], () =>
            this.#blur.shader.bindGroup("godRayBlur", { godRayBlur: data, source: from, linear: this.#linear }),
          );
          this.#blur.draw(ctx.encoder, [{ view: to, format }], [group], ctx.timing());
        }
        ctx.encoder.copyTextureToTexture(
          { texture: ctx.texture(scratch) },
          { texture: ctx.texture(io.target) },
          { width: ctx.texture(scratch).width, height: ctx.texture(scratch).height },
        );
      },
    });
  }
}
