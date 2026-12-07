import { loadShader, type LoadedShader } from "skathi:gpu";
import blendSet from "./shaders/blend.slang";

interface Loaded {
  shader: LoadedShader<typeof blendSet>;
  pipeline: GPURenderPipeline;
}

const loaded = new WeakMap<GPUDevice, Loaded>();

function load(device: GPUDevice): Loaded {
  let found = loaded.get(device);
  if (!found) {
    const shader = loadShader(device, blendSet);
    const pipeline = device.createRenderPipeline({
      layout: shader.pipelineLayout,
      vertex: { module: shader.module, entryPoint: "cover" },
      fragment: {
        module: shader.module,
        entryPoint: "fs",
        targets: [{ format: "rgba8unorm" }, { format: "r8unorm" }],
      },
      primitive: { topology: "triangle-list" },
    });
    found = { shader, pipeline };
    loaded.set(device, found);
  }
  return found;
}

export class BlendPass {
  private readonly shader: LoadedShader<typeof blendSet>;
  private readonly pipeline: GPURenderPipeline;
  readonly colors: GPUTexture[];
  readonly masks: GPUTexture[];
  readonly blank: GPUTexture;
  private index = 0;
  private readonly colorViews: GPUTextureView[];
  private readonly maskViews: GPUTextureView[];
  private readonly blankView: GPUTextureView;
  private groups = new WeakMap<GPUTextureView, WeakMap<GPUBuffer, GPUBindGroup[]>>();

  constructor(device: GPUDevice, width: number, height: number) {
    const set = load(device);
    this.shader = set.shader;
    this.pipeline = set.pipeline;
    const target = (format: GPUTextureFormat, w = width, h = height) =>
      device.createTexture({
        size: [w, h],
        format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
    this.colors = [target("rgba8unorm"), target("rgba8unorm")];
    this.masks = [target("r8unorm"), target("r8unorm")];
    this.blank = target("rgba8unorm", 1, 1);
    this.colorViews = this.colors.map((t) => t.createView());
    this.maskViews = this.masks.map((t) => t.createView());
    this.blankView = this.blank.createView();
  }

  begin(encoder: GPUCommandEncoder) {
    this.index = 0;
    encoder
      .beginRenderPass({
        colorAttachments: [
          {
            view: this.maskViews[0]!,
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: "clear",
            storeOp: "store",
          },
        ],
      })
      .end();
    return this.colorViews[0]!;
  }

  layer(encoder: GPUCommandEncoder, src: GPUTextureView | null, params: GPUBuffer) {
    const a = this.index,
      b = 1 - a;
    const source = src ?? this.blankView;
    let byBuffer = this.groups.get(source);
    if (!byBuffer) {
      byBuffer = new WeakMap();
      this.groups.set(source, byBuffer);
    }
    let pair = byBuffer.get(params);
    if (!pair) {
      pair = [];
      byBuffer.set(params, pair);
    }
    const group = (pair[a] ??= this.shader.bindGroup("blend", {
      src: source,
      dst: this.colorViews[a]!,
      mask: this.maskViews[a]!,
      blending: params,
    }));
    const views = [this.colorViews[b]!, this.maskViews[b]!];
    const pass = encoder.beginRenderPass({
      colorAttachments: views.map((view) => ({
        view,
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
        loadOp: "clear" as const,
        storeOp: "store" as const,
      })),
    });
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, group);
    pass.draw(3);
    pass.end();
    this.index = b;
  }

  get view() {
    return this.colorViews[this.index]!;
  }
  destroy() {
    for (const texture of [...this.colors, ...this.masks, this.blank]) texture.destroy();
  }
}
