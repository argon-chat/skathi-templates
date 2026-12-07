import { loadShader } from "skathi:gpu";
import finalShader from "../shaders/post/final.slang";
import { FullscreenPass, type PassOf } from "../fullscreen";
import type { RenderGraph } from "../graph";
import type { Volume } from "../volume";

/** Final: film grain, dither and the output encoding (sRGB, or the packed HDR the canvas effect unpacks). */
export class FinalPass {
  readonly #pass: PassOf<typeof finalShader>;
  readonly #data = finalShader.structs.Final.writer();

  constructor(private readonly device: GPUDevice) {
    this.#pass = new FullscreenPass(device, loadShader(device, finalShader), "final");
  }

  add(
    graph: RenderGraph,
    io: { source: string; target: string },
    settings: Volume["filmGrain"],
    frameIndex: number,
    hdrPeak: number,
    present = true,
  ) {
    this.#data
      .set("grain", [settings.enabled ? settings.intensity : 0, settings.response, frameIndex % 4096, hdrPeak])
      .upload(this.device);
    graph.addPass({
      name: "Final",
      reads: [io.source],
      writes: [io.target],
      output: present,
      run: (ctx) => {
        const source = ctx.view(io.source);
        const group = this.#pass.groups.get([source], () =>
          this.#pass.shader.bindGroup("final", { final: this.#data, source }),
        );
        this.#pass.draw(
          ctx.encoder,
          [{ view: ctx.view(io.target), format: graph.info(io.target).desc.format }],
          [group],
          ctx.timing(),
        );
      },
    });
  }
}
