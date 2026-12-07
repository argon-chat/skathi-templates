import { loadShader } from "skathi:gpu";
import ambientShader from "./shaders/ambient.slang";
import brdfShader from "./shaders/brdf-lut.slang";
import captureShader from "./shaders/environment-capture.slang";
import filterShader from "./shaders/environment-filter.slang";
import multiScatterShader from "./shaders/sky-multiscatter.slang";
import skyShader from "./shaders/sky-pass.slang";
import transmittanceShader from "./shaders/sky-transmittance.slang";
import skyViewShader from "./shaders/sky-view.slang";
import type { FrameConstants } from "./frame";
import { FullscreenPass } from "./fullscreen";
import type { RenderGraph } from "./graph";

const ENVIRONMENT_SIZE = 128;
const ENVIRONMENT_MIPS = 6;
const BRDF_SIZE = 64;

const STORAGE = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING;

/** The sky's textures, which every pass reads through the frame's bind group. */
export class SkyTextures {
  /** The transmittance LUT (256 x 64) over the split-sum BRDF (64 x 64), see `atmosphere.slang`. */
  readonly tables: GPUTexture;
  readonly multiScatter: GPUTexture;
  readonly skyView: GPUTexture;
  /** The sky's radiance, mip k prefiltered for GGX roughness k / 5. */
  readonly environment: GPUTexture;
  readonly sampler: GPUSampler;

  constructor(device: GPUDevice) {
    const make = (label: string, width: number, height: number, layers = 1, mips = 1, usage = STORAGE) =>
      device.createTexture({ label, size: [width, height, layers], format: "rgba16float", mipLevelCount: mips, usage });
    this.tables = make("sky tables", 256, 128);
    this.multiScatter = make("sky multiple scattering", 32, 32);
    this.skyView = make("sky view", 192, 108);
    this.environment = make(
      "environment",
      ENVIRONMENT_SIZE,
      ENVIRONMENT_SIZE,
      6,
      ENVIRONMENT_MIPS,
      STORAGE | GPUTextureUsage.COPY_DST,
    );
    this.sampler = device.createSampler({
      label: "sky",
      magFilter: "linear",
      minFilter: "linear",
      mipmapFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });
  }

  /** The frame block's sky bindings. */
  bindings() {
    return {
      skyTables: this.tables.createView(),
      skyView: this.skyView.createView(),
      environment: this.environment.createView({ dimension: "cube" }),
      skySampler: this.sampler,
    };
  }

  destroy() {
    for (const t of [this.tables, this.multiScatter, this.skyView, this.environment]) t.destroy();
  }
}

interface Kernel {
  pipeline: GPUComputePipeline;
  group: GPUBindGroup;
  size: [number, number, number];
  /** Binds the frame block at group 0 and its own at 1. */
  frame?: boolean;
}

/**
 * Sky lighting, rebuilt when the sky changes: the atmosphere's LUTs, the sky captured into a cube and
 * prefiltered for GGX, and the ambient probe's spherical harmonics. The BRDF LUT is made once.
 */
export class SkyLighting {
  readonly #kernels: Kernel[] = [];
  readonly #filters: Kernel[] = [];
  readonly #ambient: Kernel;
  readonly #brdf: Kernel;
  readonly #capture: GPUTexture;
  readonly #staging: GPUBuffer;
  #dirty = true;
  #brdfDone = false;

  constructor(
    device: GPUDevice,
    private readonly frame: FrameConstants,
  ) {
    const sky = frame.sky;
    const linear = sky.sampler;
    const view = (t: GPUTexture, mip = 0) =>
      t.createView({ baseMipLevel: mip, mipLevelCount: 1, ...(t.depthOrArrayLayers > 1 ? { dimension: "2d-array" as const } : {}) });
    const groups = (n: number, size: number) => Math.ceil(n / size);

    const transmittance = loadShader(device, transmittanceShader);
    this.#kernels.push({
      pipeline: device.createComputePipeline({ label: "sky transmittance", layout: transmittance.pipelineLayout, compute: transmittance.compute }),
      group: transmittance.bindGroup("skyTransmittance", { view: frame.writer, target: view(sky.tables) }),
      size: [groups(256, 8), groups(64, 8), 1],
    });
    const multi = loadShader(device, multiScatterShader);
    this.#kernels.push({
      pipeline: device.createComputePipeline({ label: "sky multiple scattering", layout: multi.pipelineLayout, compute: multi.compute }),
      group: multi.bindGroup("skyMultiScatter", {
        view: frame.writer,
        transmittance: sky.tables.createView(),
        linear,
        target: view(sky.multiScatter),
      }),
      size: [4, 4, 1],
    });
    const skyView = loadShader(device, skyViewShader);
    this.#kernels.push({
      pipeline: device.createComputePipeline({ label: "sky view", layout: skyView.pipelineLayout, compute: skyView.compute }),
      group: skyView.bindGroup("skyView", {
        view: frame.writer,
        transmittance: sky.tables.createView(),
        multiScatter: sky.multiScatter.createView(),
        linear,
        target: view(sky.skyView),
      }),
      size: [groups(192, 8), groups(108, 8), 1],
    });

    this.#capture = device.createTexture({
      label: "environment capture",
      size: [ENVIRONMENT_SIZE, ENVIRONMENT_SIZE, 6],
      format: "rgba16float",
      usage: STORAGE | GPUTextureUsage.COPY_SRC,
    });
    const capture = loadShader(device, captureShader);
    this.#kernels.push({
      pipeline: device.createComputePipeline({
        label: "environment capture",
        layout: capture.pipelineLayout,
        compute: { module: capture.module, entryPoint: "captureEnvironment" },
      }),
      group: capture.bindGroup("capture", { faces: view(this.#capture) }),
      size: [groups(ENVIRONMENT_SIZE, 8), groups(ENVIRONMENT_SIZE, 8), 6],
      frame: true,
    });

    const filter = loadShader(device, filterShader);
    const filterPipeline = device.createComputePipeline({ label: "environment filter", layout: filter.pipelineLayout, compute: filter.compute });
    const source = this.#capture.createView({ dimension: "cube" });
    for (let mip = 1; mip < ENVIRONMENT_MIPS; mip++) {
      const data = filterShader.structs.EnvironmentFilter.writer().setAll({ roughness: mip / (ENVIRONMENT_MIPS - 1) });
      data.upload(device);
      const size = ENVIRONMENT_SIZE >> mip;
      this.#filters.push({
        pipeline: filterPipeline,
        group: filter.bindGroup("environmentFilter", { environmentFilter: data, source, linear, target: view(sky.environment, mip) }),
        size: [groups(size, 8), groups(size, 8), 6],
      });
    }

    this.#staging = device.createBuffer({ label: "ambient probe staging", size: 9 * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const ambient = loadShader(device, ambientShader);
    this.#ambient = {
      pipeline: device.createComputePipeline({ label: "ambient probe", layout: ambient.pipelineLayout, compute: ambient.compute }),
      group: ambient.bindGroup("ambientProbe", { sky: sky.environment.createView({ dimension: "cube" }), linear, coefficients: this.#staging }),
      size: [1, 1, 1],
    };

    const brdf = loadShader(device, brdfShader);
    this.#brdf = {
      pipeline: device.createComputePipeline({ label: "environment BRDF", layout: brdf.pipelineLayout, compute: brdf.compute }),
      group: brdf.bindGroup("brdfLut", { target: view(sky.tables) }),
      size: [groups(BRDF_SIZE, 8), groups(BRDF_SIZE, 8), 1],
    };
  }

  invalidate() {
    this.#dirty = true;
  }

  add(graph: RenderGraph) {
    if (!this.#dirty && this.#brdfDone) return;
    const first = !this.#brdfDone;
    this.#dirty = false;
    this.#brdfDone = true;
    graph.addPass({
      name: "Sky LUTs and environment",
      reads: [],
      writes: [],
      output: true,
      run: (ctx) => {
        const dispatch = (k: Kernel, pass: GPUComputePassEncoder) => {
          pass.setPipeline(k.pipeline);
          if (k.frame) {
            pass.setBindGroup(0, this.frame.group);
            pass.setBindGroup(1, k.group);
          } else pass.setBindGroup(0, k.group);
          pass.dispatchWorkgroups(...k.size);
        };
        const encoder = ctx.encoder;
        let pass = encoder.beginComputePass({ label: "sky LUTs", ...ctx.timing() });
        if (first) dispatch(this.#brdf, pass);
        for (const k of this.#kernels) dispatch(k, pass);
        pass.end();
        encoder.copyTextureToTexture(
          { texture: this.#capture },
          { texture: this.frame.sky.environment, mipLevel: 0 },
          [ENVIRONMENT_SIZE, ENVIRONMENT_SIZE, 6],
        );
        pass = encoder.beginComputePass({ label: "environment filter" });
        for (const k of this.#filters) dispatch(k, pass);
        dispatch(this.#ambient, pass);
        pass.end();
        encoder.copyBufferToBuffer(this.#staging, 0, this.frame.ambient, 0, 9 * 16);
      },
    });
  }

  destroy() {
    this.#capture.destroy();
    this.#staging.destroy();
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
