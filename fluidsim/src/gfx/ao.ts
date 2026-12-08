import { loadShader } from "skathi:gpu";
import aoShader from "./shaders/ao.slang";
import blurShader from "./shaders/ao-blur.slang";
import type { FrameConstants } from "./frame";
import { FullscreenPass, type PassOf } from "./fullscreen";
import type { RenderGraph } from "./graph";
import type { RayTracedPasses } from "./raytracing";

export interface OcclusionSettings {
  /** Radius of the hemisphere sampled around each pixel at 12 m from the camera (m). */
  radius: number;
  /** An exponent on the openness: above 1 darkens creases more. */
  strength: number;
}

/**
 * Ground-truth ambient occlusion with bent normals and its depth-aware blur, between the G-buffer and lighting.
 * With `traced`, rays against the scene take the place of GTAO and the same blur follows.
 */
export class AmbientOcclusionPass {
  readonly #ao: PassOf<typeof aoShader>;
  readonly #blur: PassOf<typeof blurShader>;
  readonly #settings = aoShader.structs.AmbientOcclusion.writer();
  readonly #directions = [blurShader.structs.AoBlur.writer(), blurShader.structs.AoBlur.writer()];

  constructor(
    private readonly device: GPUDevice,
    private readonly frame: FrameConstants,
  ) {
    this.#ao = new FullscreenPass(device, loadShader(device, aoShader), "ambient occlusion");
    this.#blur = new FullscreenPass(device, loadShader(device, blurShader), "ambient occlusion blur");
    this.#directions[0]!.setAll({ direction: [1, 0] }).upload(device);
    this.#directions[1]!.setAll({ direction: [0, 1] }).upload(device);
  }

  add(
    graph: RenderGraph,
    io: { depth: string; normals: string; target: string },
    s: OcclusionSettings,
    traced: { passes: RayTracedPasses; rays: number } | null = null,
  ) {
    const raw = `${io.target} (raw)`;
    graph.createTexture(raw, { format: "rgba8unorm", visual: "color" });
    graph.createTexture(`${io.target} (half)`, { format: "rgba8unorm" });
    graph.createTexture(io.target, { format: "rgba8unorm", visual: "color" });
    if (traced) traced.passes.addOcclusion(graph, { depth: io.depth, normals: io.normals, target: raw }, { ...s, rays: traced.rays });
    else this.#addGtao(graph, io, raw, s);
    this.#addBlur(graph, io, raw);
  }

  #addGtao(graph: RenderGraph, io: { depth: string; normals: string }, raw: string, s: OcclusionSettings) {
    this.#settings.setAll({ settings: [s.radius, s.strength, 0, 0] }).upload(this.device);
    graph.addPass({
      name: "Ambient occlusion",
      reads: [io.depth, io.normals],
      writes: [raw],
      run: (ctx) => {
        const depth = ctx.view(io.depth);
        const normals = ctx.view(io.normals);
        const group = this.#ao.groups.get([depth, normals], () =>
          this.#ao.shader.bindGroup("ambientOcclusion", { ambientOcclusion: this.#settings, depth, normals }),
        );
        this.#ao.draw(
          ctx.encoder,
          [{ view: ctx.view(raw), format: "rgba8unorm" }],
          [group, this.frame.group],
          ctx.timing(),
        );
      },
    });
  }

  #addBlur(graph: RenderGraph, io: { depth: string; target: string }, raw: string) {
    graph.addPass({
      name: "Ambient occlusion blur",
      reads: [raw, io.depth],
      writes: [`${io.target} (half)`, io.target],
      run: (ctx) => {
        const depth = ctx.view(io.depth);
        const steps = [
          [raw, `${io.target} (half)`],
          [`${io.target} (half)`, io.target],
        ] as const;
        steps.forEach(([from, to], axis) => {
          const source = ctx.view(from);
          const data = this.#directions[axis]!;
          const group = this.#blur.groups.get([source, depth, axis], () =>
            this.#blur.shader.bindGroup("aoBlur", { aoBlur: data, source, depth }),
          );
          this.#blur.draw(
            ctx.encoder,
            [{ view: ctx.view(to), format: "rgba8unorm" }],
            [group, this.frame.group],
            ctx.timing(),
          );
        });
      },
    });
  }
}
