import { loadShader } from "skathi:gpu";
import fogShader from "./shaders/fog.slang";
import type { FrameConstants } from "./frame";
import { FullscreenPass, type PassOf } from "./fullscreen";
import type { RenderGraph } from "./graph";

const FOG_BLEND: GPUBlendState = {
  color: { srcFactor: "one", dstFactor: "src-alpha", operation: "add" },
  alpha: { srcFactor: "zero", dstFactor: "one", operation: "add" },
};

/** Height fog over every surface of the frame, blended onto the lit target: colour × transmittance + in-scatter. */
export class FogPass {
  readonly #pass: PassOf<typeof fogShader>;

  constructor(
    device: GPUDevice,
    private readonly frame: FrameConstants,
  ) {
    this.#pass = new FullscreenPass(device, loadShader(device, fogShader), "fog");
  }

  /** `overlay` is linear view distance of a surface drawn over the depth buffer (0 where none). */
  add(graph: RenderGraph, io: { depth: string; overlay: string; target: string }) {
    graph.addPass({
      name: "Fog",
      reads: [io.depth, io.overlay],
      writes: [io.target],
      run: (ctx) => {
        const depth = ctx.view(io.depth);
        const overlay = ctx.view(io.overlay);
        const group = this.#pass.groups.get([depth, overlay], () =>
          this.#pass.shader.bindGroup("heightFog", { depth, overlay }),
        );
        this.#pass.draw(
          ctx.encoder,
          [{ view: ctx.view(io.target), format: graph.info(io.target).desc.format, load: true, blend: FOG_BLEND }],
          [group, this.frame.group],
          ctx.timing(),
        );
      },
    });
  }
}
