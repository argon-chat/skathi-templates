import { loadShader } from "skathi:gpu";
import ambientShader from "./shaders/ambient.slang";
import skyShader from "./shaders/sky-pass.slang";
import type { FrameConstants } from "./frame";
import { FullscreenPass } from "./fullscreen";
import type { RenderGraph } from "./graph";

/** The ambient probe: re-integrates the sky into spherical harmonics when the sky changes. */
export class AmbientProbe {
  readonly #pipeline: GPUComputePipeline;
  readonly #group: GPUBindGroup;
  #dirty = true;

  constructor(device: GPUDevice, frame: FrameConstants) {
    const shader = loadShader(device, ambientShader);
    this.#pipeline = device.createComputePipeline({
      label: "ambient probe",
      layout: shader.pipelineLayout,
      compute: shader.compute,
    });
    this.#group = shader.bindGroup("ambientProbe", { view: frame.writer, coefficients: frame.ambient });
  }

  invalidate() {
    this.#dirty = true;
  }

  add(graph: RenderGraph) {
    if (!this.#dirty) return;
    this.#dirty = false;
    graph.addPass({
      name: "Ambient probe",
      reads: [],
      writes: [],
      output: true,
      run: (ctx) => {
        const pass = ctx.encoder.beginComputePass({ label: "ambient probe", ...ctx.timing() });
        pass.setPipeline(this.#pipeline);
        pass.setBindGroup(0, this.#group);
        pass.dispatchWorkgroups(1);
        pass.end();
      },
    });
  }
}

/** Sky: fills every pixel the opaque scene left at the far plane. */
export class SkyPass {
  readonly #pass: FullscreenPass;

  constructor(
    device: GPUDevice,
    private readonly frame: FrameConstants,
  ) {
    this.#pass = new FullscreenPass(device, loadShader(device, skyShader), "sky");
  }

  add(graph: RenderGraph, io: { depth: string; target: string }) {
    graph.addPass({
      name: "Sky",
      reads: [io.depth],
      writes: [io.target],
      run: (ctx) => {
        const depth = ctx.view(io.depth);
        const group = this.#pass.groups.get([depth], () => this.#pass.shader.bindGroup("skyPass", { depth }));
        this.#pass.draw(
          ctx.encoder,
          [{ view: ctx.view(io.target), format: graph.info(io.target).desc.format, load: true }],
          [group, this.frame.group],
          ctx.timing(),
        );
      },
    });
  }
}
