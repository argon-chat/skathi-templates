import { loadShader } from "skathi:gpu";
import debugShader from "./shaders/debug-view.slang";
import { FullscreenPass, type PassOf } from "./fullscreen";
import type { RenderGraph, Visual } from "./graph";

const KIND: Record<Visual, number> = {
  hdr: 0,
  color: 1,
  depth: 2,
  "linear-depth": 3,
  normal: 4,
  scalar: 5,
  mask: 6,
};

/**
 * Frame debugger: shows one of the frame's textures on the canvas instead of the final image. The graph
 * then culls every pass the chosen texture does not depend on, so what is drawn is exactly the frame up
 * to that point.
 */
export class DebugView {
  readonly #pass: PassOf<typeof debugShader>;
  readonly #data = debugShader.structs.DebugView.writer();

  constructor(private readonly device: GPUDevice) {
    this.#pass = new FullscreenPass(device, loadShader(device, debugShader), "debug view");
  }

  add(
    graph: RenderGraph,
    io: { source: string; mip?: number; target: string },
    view: { exposure: number; near: number; far: number; scalarScale?: number },
  ) {
    const info = graph.info(io.source);
    const kind = info.desc.visual ?? "color";
    const scale = kind === "hdr" ? view.exposure : (view.scalarScale ?? 1);
    this.#data.set("mode", [KIND[kind], scale, view.near, view.far]).upload(this.device);
    graph.addPass({
      name: "Debug view",
      reads: [io.source],
      writes: [io.target],
      output: true,
      run: (ctx) => {
        const source = ctx.view(io.source, info.mips > 1 ? Math.min(io.mip ?? 0, info.mips - 1) : undefined);
        const group = this.#pass.groups.get([source], () =>
          this.#pass.shader.bindGroup("debugView", { debugView: this.#data, source }),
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
