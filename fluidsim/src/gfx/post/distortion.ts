import { loadShader } from "skathi:gpu";
import distortionShader from "../shaders/post/distortion.slang";
import type { FrameConstants } from "../frame";
import { FullscreenPass, samplers, type PassOf } from "../fullscreen";
import type { RenderGraph } from "../graph";
import type { Volume } from "../volume";

/** Heat haze and the underwater look: the first pass of post, on the HDR frame. */
export class Distortion {
  readonly #pass: PassOf<typeof distortionShader>;
  readonly #data = distortionShader.structs.Distortion.writer();
  readonly #linear: GPUSampler;

  constructor(
    private readonly device: GPUDevice,
    private readonly frame: FrameConstants,
  ) {
    this.#pass = new FullscreenPass(device, loadShader(device, distortionShader), "distortion");
    this.#linear = samplers(device).linear;
  }

  /** `medium` holds the camera's medium in its first float4 (x: under water, y: depth below the surface). */
  add(
    graph: RenderGraph,
    io: { source: string; depth: string; target: string; medium: GPUBuffer },
    volume: Volume,
    hazeBase: number,
  ) {
    const haze = volume.heatHaze;
    const water = volume.underwater;
    this.#data
      .setAll({
        haze: [haze.enabled ? haze.strength : 0, haze.scale, haze.height, hazeBase],
        water: [...water.tint, water.ripple],
        options: [water.density, water.enabled ? 1 : 0, 0, 0],
      })
      .upload(this.device);
    graph.createTexture(io.target, { format: "rgba16float", visual: "hdr" });
    graph.addPass({
      name: "Distortion and underwater",
      reads: [io.source, io.depth],
      writes: [io.target],
      run: (ctx) => {
        const source = ctx.view(io.source);
        const depth = ctx.view(io.depth);
        const group = this.#pass.groups.get([source, depth, io.medium], () =>
          this.#pass.shader.bindGroup("distortion", {
            distortion: this.#data,
            source,
            linear: this.#linear,
            depth,
            medium: { buffer: io.medium, offset: 0, size: 16 },
          }),
        );
        this.#pass.draw(
          ctx.encoder,
          [{ view: ctx.view(io.target), format: "rgba16float" }],
          [group, this.frame.group],
          ctx.timing(),
        );
      },
    });
  }
}
