// The opaque scenery's passes, in frame order: G-buffer (ray-marched, with depth), sun shadows,
// deferred lighting. Each reads and writes graph textures by name; see the shader of each for why it
// sits where it does.

import { loadShader } from "skathi:gpu";
import gbufferShader from "./shaders/gbuffer.slang";
import lightingShader from "./shaders/lighting.slang";
import shadowShader from "./shaders/shadows.slang";
import type { FrameConstants } from "../gfx/frame";
import { FullscreenPass, type PassOf } from "../gfx/fullscreen";
import type { RenderGraph } from "../gfx/graph";
import type { SceneWorld } from "./world";

export interface GBufferNames {
  albedo: string;
  normals: string;
  emission: string;
  depth: string;
}

export class GBufferPass {
  readonly #pass: PassOf<typeof gbufferShader>;

  constructor(
    device: GPUDevice,
    private readonly frame: FrameConstants,
  ) {
    const shader = loadShader(device, gbufferShader);
    this.#pass = new FullscreenPass(device, shader, "g-buffer", {
      vertex: { module: shader.module, entryPoint: "cover" },
      fragment: { module: shader.module, entryPoint: "gbuffer" },
    });
  }

  add(graph: RenderGraph, world: SceneWorld, out: GBufferNames) {
    graph.createTexture(out.albedo, { format: "rgba8unorm", visual: "color" });
    graph.createTexture(out.normals, { format: "rgba16float", visual: "normal" });
    graph.createTexture(out.emission, { format: "rgba16float", visual: "hdr" });
    graph.createTexture(out.depth, { format: "depth32float", visual: "depth" });
    graph.addPass({
      name: "G-buffer (scenery)",
      reads: [],
      writes: [out.albedo, out.normals, out.emission, out.depth],
      run: (ctx) => {
        this.#pass.draw(
          ctx.encoder,
          [
            { view: ctx.view(out.albedo), format: "rgba8unorm" },
            { view: ctx.view(out.normals), format: "rgba16float" },
            { view: ctx.view(out.emission), format: "rgba16float" },
          ],
          [this.frame.group, world.group],
          ctx.timing(),
          { view: ctx.view(out.depth), format: "depth32float", write: true, compare: "always" },
        );
      },
    });
  }
}

export class ShadowPass {
  readonly #pass: PassOf<typeof shadowShader>;

  constructor(
    device: GPUDevice,
    private readonly frame: FrameConstants,
  ) {
    this.#pass = new FullscreenPass(device, loadShader(device, shadowShader), "sun shadows");
  }

  add(graph: RenderGraph, world: SceneWorld, io: { depth: string; normals: string; target: string }) {
    graph.createTexture(io.target, { format: "r8unorm", visual: "mask" });
    graph.addPass({
      name: "Sun shadows",
      reads: [io.depth, io.normals],
      writes: [io.target],
      run: (ctx) => {
        const depth = ctx.view(io.depth);
        const normals = ctx.view(io.normals);
        const group = this.#pass.groups.get([depth, normals], () =>
          this.#pass.shader.bindGroup("sunShadows", { depth, normals }),
        );
        this.#pass.draw(
          ctx.encoder,
          [{ view: ctx.view(io.target), format: "r8unorm", clear: [1, 1, 1, 1] }],
          [group, this.frame.group, world.group],
          ctx.timing(),
        );
      },
    });
  }
}

export class LightingPass {
  readonly #pass: PassOf<typeof lightingShader>;

  constructor(
    device: GPUDevice,
    private readonly frame: FrameConstants,
  ) {
    this.#pass = new FullscreenPass(device, loadShader(device, lightingShader), "deferred lighting");
  }

  add(graph: RenderGraph, world: SceneWorld, io: GBufferNames & { shadow: string; target: string }) {
    graph.createTexture(io.target, { format: "rgba16float", visual: "hdr" });
    graph.addPass({
      name: "Deferred lighting",
      reads: [io.albedo, io.normals, io.emission, io.depth, io.shadow],
      writes: [io.target],
      run: (ctx) => {
        const views = {
          depth: ctx.view(io.depth),
          albedo: ctx.view(io.albedo),
          normals: ctx.view(io.normals),
          emission: ctx.view(io.emission),
          shadow: ctx.view(io.shadow),
        };
        const group = this.#pass.groups.get(Object.values(views), () =>
          this.#pass.shader.bindGroup("deferredLighting", views),
        );
        this.#pass.draw(
          ctx.encoder,
          [{ view: ctx.view(io.target), format: "rgba16float", clear: [0, 0, 0, 1] }],
          [group, this.frame.group, world.group],
          ctx.timing(),
        );
      },
    });
  }
}
