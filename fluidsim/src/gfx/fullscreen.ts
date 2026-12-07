import type { LoadedFullscreenPass, LoadedShader, LoadedShaderSet, ShaderDescriptor } from "skathi:gpu";
import type { Timing } from "./graph";

/** The samplers the passes share, one set per device. */
const samplerSets = new WeakMap<GPUDevice, { linear: GPUSampler; nearest: GPUSampler }>();

export function samplers(device: GPUDevice): { linear: GPUSampler; nearest: GPUSampler } {
  let s = samplerSets.get(device);
  if (!s) {
    s = {
      linear: device.createSampler({
        label: "linear clamp",
        magFilter: "linear",
        minFilter: "linear",
        mipmapFilter: "linear",
        addressModeU: "clamp-to-edge",
        addressModeV: "clamp-to-edge",
        addressModeW: "clamp-to-edge",
      }),
      nearest: device.createSampler({ label: "nearest clamp" }),
    };
    samplerSets.set(device, s);
  }
  return s;
}

const ids = new WeakMap<object, number>();
let nextId = 1;
const idOf = (o: object) => {
  let id = ids.get(o);
  if (id === undefined) ids.set(o, (id = nextId++));
  return id;
};

/**
 * Bind groups made once per combination of resources. Keyed by the identity of the views, buffers and
 * samplers they bind; a pooled texture keeps its view (see `viewOf`), so a steady frame makes none.
 */
export class BindGroupCache {
  #groups = new Map<string, GPUBindGroup>();

  get(parts: readonly (object | number | string)[], make: () => GPUBindGroup): GPUBindGroup {
    const key = parts.map((p) => (typeof p === "object" ? `#${idOf(p)}` : String(p))).join("|");
    let group = this.#groups.get(key);
    if (!group) {
      if (this.#groups.size > 512) this.#groups.clear();
      this.#groups.set(key, (group = make()));
    }
    return group;
  }
}

export interface FullscreenTarget {
  view: GPUTextureView;
  format: GPUTextureFormat;
  /** Keep what is there (blending onto it) instead of clearing. */
  load?: boolean;
  clear?: [number, number, number, number];
  blend?: GPUBlendState;
}

export interface FullscreenDepth {
  view: GPUTextureView;
  format: GPUTextureFormat;
  write: boolean;
  compare: GPUCompareFunction;
  load?: boolean;
}

/**
 * A fullscreen shader drawn as one triangle into one or more targets: an `IFullscreenPass`, or a set whose
 * vertex and fragment entry points are given as `stages`. Pipelines are made per target format.
 */
export class FullscreenPass<S extends LoadedShaderSet = LoadedShaderSet> {
  #pipelines = new Map<string, GPURenderPipeline>();
  readonly groups = new BindGroupCache();
  readonly #stages: LoadedFullscreenPass;

  constructor(
    private readonly device: GPUDevice,
    readonly shader: S & Partial<LoadedFullscreenPass>,
    private readonly label: string,
    stages?: LoadedFullscreenPass,
  ) {
    const own = shader.vertex && shader.fragment ? { vertex: shader.vertex, fragment: shader.fragment } : undefined;
    const chosen = stages ?? own;
    if (!chosen) throw new Error(`${label}: the shader has no fullscreen stages`);
    this.#stages = chosen;
  }

  pipeline(targets: readonly FullscreenTarget[], depth?: FullscreenDepth): GPURenderPipeline {
    const key =
      targets.map((t) => `${t.format}/${JSON.stringify(t.blend ?? null)}`).join(",") +
      (depth ? `|${depth.format}/${depth.write}/${depth.compare}` : "");
    let p = this.#pipelines.get(key);
    if (!p) {
      p = this.device.createRenderPipeline({
        label: this.label,
        layout: this.shader.pipelineLayout,
        vertex: this.#stages.vertex,
        fragment: {
          ...this.#stages.fragment,
          targets: targets.map((t) => ({ format: t.format, ...(t.blend ? { blend: t.blend } : {}) })),
        },
        primitive: { topology: "triangle-list" },
        ...(depth
          ? { depthStencil: { format: depth.format, depthWriteEnabled: depth.write, depthCompare: depth.compare } }
          : {}),
      });
      this.#pipelines.set(key, p);
    }
    return p;
  }

  draw(
    encoder: GPUCommandEncoder,
    targets: readonly FullscreenTarget[],
    groups: readonly GPUBindGroup[],
    timing: Timing = {},
    depth?: FullscreenDepth,
  ) {
    const pass = encoder.beginRenderPass({
      label: this.label,
      colorAttachments: targets.map((t) => ({
        view: t.view,
        loadOp: t.load ? "load" : "clear",
        storeOp: "store",
        clearValue: t.clear ?? [0, 0, 0, 0],
      })),
      ...(depth
        ? {
            depthStencilAttachment: {
              view: depth.view,
              depthLoadOp: depth.load ? "load" : "clear",
              depthStoreOp: "store",
              depthClearValue: 1,
            },
          }
        : {}),
      ...timing,
    });
    pass.setPipeline(this.pipeline(targets, depth));
    groups.forEach((g, i) => pass.setBindGroup(i, g));
    pass.draw(3);
    pass.end();
  }
}

export const ADDITIVE: GPUBlendState = {
  color: { srcFactor: "one", dstFactor: "one", operation: "add" },
  alpha: { srcFactor: "one", dstFactor: "one", operation: "add" },
};

export const ALPHA_OVER: GPUBlendState = {
  color: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
  alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
};

export type PassOf<D extends ShaderDescriptor> = FullscreenPass<LoadedShader<D>>;
