import { loadShader, readBuffer } from "skathi:gpu";
import histogramShader from "./shaders/exposure-histogram.slang";
import type { RenderGraph } from "./graph";
import type { Volume } from "./volume";
import { EXPOSURE_HISTOGRAM, ev100FromLuminance, histogramLog2Mean } from "./exposure";

const { bins: BINS, low: LOW, range: RANGE } = EXPOSURE_HISTOGRAM;
/** How fast the eye adapts, 1/s: toward a brighter scene and toward a darker one. */
const SPEED = { up: 3, down: 1 };

/**
 * Histogram auto exposure: the frame's luminance is binned on the GPU, read back a few frames late, and
 * the exposure eases toward the EV that puts the scene's middle at middle grey.
 */
export class AutoExposure {
  readonly #shader;
  readonly #pipeline: GPUComputePipeline;
  readonly #bins: GPUBuffer;
  readonly #data = histogramShader.structs.ExposureHistogram.writer();
  #target: number | null = null;
  #ev: number | null = null;
  #reading = false;
  #snap = true;

  constructor(private readonly device: GPUDevice) {
    this.#shader = loadShader(device, histogramShader);
    this.#pipeline = device.createComputePipeline({
      label: "exposure histogram",
      layout: this.#shader.pipelineLayout,
      compute: this.#shader.compute,
    });
    this.#bins = device.createBuffer({
      label: "exposure histogram",
      size: BINS * 8,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
  }

  /** Jumps to the next measurement instead of easing toward it, as after a scene load. */
  reset() {
    this.#snap = true;
    this.#target = null;
  }

  /** The EV100 to light this frame with. */
  ev100(volume: Volume, dt: number): number {
    const e = volume.exposure;
    if (e.mode === "fixed") {
      this.#ev = e.ev100;
      return e.ev100;
    }
    if (this.#target === null) return this.#ev ?? e.ev100;
    const target = Math.min(e.maxEv, Math.max(e.minEv, this.#target));
    if (this.#ev === null || this.#snap) {
      this.#snap = false;
      this.#ev = target;
    } else {
      const speed = target > this.#ev ? SPEED.up : SPEED.down;
      this.#ev += (target - this.#ev) * (1 - Math.exp(-Math.min(dt, 0.25) * speed));
    }
    return this.#ev;
  }

  add(graph: RenderGraph, source: string, volume: Volume, preExposure: number) {
    if (volume.exposure.mode === "fixed") return;
    this.#data.setAll({ range: [1 / preExposure, LOW, RANGE, 0] }).upload(this.device);
    graph.addPass({
      name: "Exposure histogram",
      reads: [source],
      writes: [],
      output: true,
      run: (ctx) => {
        const view = ctx.view(source);
        const group = this.#shader.bindGroup("exposureHistogram", {
          exposureHistogram: this.#data,
          source: view,
          bins: this.#bins,
        });
        ctx.encoder.clearBuffer(this.#bins);
        const pass = ctx.encoder.beginComputePass({ label: "exposure histogram", ...ctx.timing() });
        pass.setPipeline(this.#pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(Math.ceil(ctx.width / 16), Math.ceil(ctx.height / 16));
        pass.end();
      },
    });
  }

  /** Reads this frame's histogram back, once the previous read has landed. Call after the frame is submitted. */
  poll() {
    if (this.#reading) return;
    this.#reading = true;
    readBuffer(this.device, this.#bins)
      .then((bytes) => {
        const words = new Uint32Array(bytes);
        const counts = new Array<number>(BINS);
        for (let i = 0; i < BINS; i++) counts[i] = words[i * 2 + 1] ?? 0;
        const mean = histogramLog2Mean(counts);
        if (mean !== null) this.#target = ev100FromLuminance(Math.pow(2, mean));
      })
      .catch(() => {})
      .finally(() => {
        this.#reading = false;
      });
  }

  destroy() {
    this.#bins.destroy();
  }
}
