import { loadShader } from "skathi:gpu";
import taaShader from "./shaders/taa.slang";
import type { FrameConstants } from "./frame";
import { FullscreenPass, samplers, type PassOf } from "./fullscreen";
import type { RenderGraph } from "./graph";

/** The radical inverse of `i` in `base`: the Halton sequence the jitter walks. */
function halton(i: number, base: number): number {
  let f = 1;
  let r = 0;
  for (let n = i; n > 0; n = Math.floor(n / base)) {
    f /= base;
    r += f * (n % base);
  }
  return r;
}

/**
 * Temporal anti-aliasing: the projection's sub-pixel jitter and the resolve that blends each frame into
 * the last. The two history images live outside the graph, since they outlive a frame.
 */
export class TemporalAntiAliasing {
  readonly #pass: PassOf<typeof taaShader>;
  #images: GPUTexture[] = [];
  #index = 0;
  #valid = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly frame: FrameConstants,
  ) {
    this.#pass = new FullscreenPass(device, loadShader(device, taaShader), "temporal anti-aliasing");
  }

  /** This frame's jitter in clip units, for a viewport `width` by `height`. */
  jitter(frameIndex: number, width: number, height: number): [number, number] {
    const i = (frameIndex % 16) + 1;
    return [((halton(i, 2) - 0.5) * 2) / width, ((halton(i, 3) - 0.5) * 2) / height];
  }

  /** Whether the frame about to be drawn can blend with the last one. */
  get hasHistory(): boolean {
    return this.#valid;
  }

  /** Forget the history: after a cut, a scene change or a resize. */
  reset() {
    this.#valid = false;
  }

  #ensure(width: number, height: number) {
    const first = this.#images[0];
    if (first && first.width === width && first.height === height) return;
    for (const t of this.#images) t.destroy();
    this.#images = [0, 1].map((i) =>
      this.device.createTexture({
        label: `taa history ${i}`,
        size: [width, height],
        format: "rgba16float",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
      }),
    );
    this.#valid = false;
  }

  /** Last frame's resolved image, for passes before the resolve that reproject it. */
  previous(graph: RenderGraph): string {
    this.#ensure(graph.width, graph.height);
    return graph.importTexture("Previous frame", this.#images[this.#index]!);
  }

  /** Adds the resolve; returns the name of the resolved image. */
  add(graph: RenderGraph, io: { color: string; depth: string; fluidDepth: string }): string {
    this.#ensure(graph.width, graph.height);
    this.#index ^= 1;
    const history = graph.importTexture("TAA history", this.#images[this.#index ^ 1]!);
    const resolved = graph.importTexture("Anti-aliased", this.#images[this.#index]!, "hdr");
    graph.addPass({
      name: "Temporal anti-aliasing",
      reads: [io.color, history, io.depth, io.fluidDepth],
      writes: [resolved],
      run: (ctx) => {
        const views = {
          current: ctx.view(io.color),
          history: ctx.view(history),
          depth: ctx.view(io.depth),
          fluidDepth: ctx.view(io.fluidDepth),
        };
        const group = this.#pass.groups.get(Object.values(views), () =>
          this.#pass.shader.bindGroup("temporalAntiAliasing", { ...views, linear: samplers(this.device).linear }),
        );
        this.#pass.draw(
          ctx.encoder,
          [{ view: ctx.view(resolved), format: "rgba16float" }],
          [group, this.frame.group],
          ctx.timing(),
        );
      },
    });
    this.#valid = true;
    return resolved;
  }

  destroy() {
    for (const t of this.#images) t.destroy();
  }
}
