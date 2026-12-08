// A small render graph: each frame declares its transient textures and an ordered list of passes with
// what each reads and writes. `compile` drops passes whose results nobody reads, checks that every
// read was written earlier, and works out each texture's lifetime so a texture whose last reader has
// run goes back to the pool for a later pass to reuse. `execute` runs the passes in order.

import type { GpuTimer } from "skathi:gpu";
import { TexturePool } from "./pool";

/** How the frame debugger shows a texture. */
export type Visual = "hdr" | "color" | "depth" | "linear-depth" | "normal" | "scalar" | "mask";

export interface TextureDesc {
  format: GPUTextureFormat;
  /** Fraction of the viewport, 1 by default; ignored when `width` and `height` are given. */
  scale?: number;
  width?: number;
  height?: number;
  /** Mip levels, or "full" for a chain down to 1x1. */
  mips?: number | "full";
  /** Usages beyond RENDER_ATTACHMENT, TEXTURE_BINDING and COPY_SRC. */
  usage?: number;
  /** Shown in the frame debugger when set. */
  visual?: Visual;
  /** Made only to be looked at: listed in the frame debugger although no pass reads it. */
  debugOnly?: boolean;
}

export type Timing = { timestampWrites?: GPURenderPassTimestampWrites };

export interface PassContext {
  readonly encoder: GPUCommandEncoder;
  /** The viewport in pixels. */
  readonly width: number;
  readonly height: number;
  texture(name: string): GPUTexture;
  /** A view of one mip level (all levels when `mip` is undefined). */
  view(name: string, mip?: number): GPUTextureView;
  /** Spread into a pass descriptor to time it under this pass's name. */
  timing(): Timing;
}

export interface PassDesc {
  name: string;
  reads: readonly string[];
  writes: readonly string[];
  /** Never culled: it writes something outside the graph (the canvas, a buffer the simulation reads). */
  output?: boolean;
  run(ctx: PassContext): void;
}

export interface GraphTexture {
  name: string;
  desc: TextureDesc;
  width: number;
  height: number;
  mips: number;
  imported: GPUTexture | null;
}

export interface CompiledPass {
  name: string;
  reads: readonly string[];
  writes: readonly string[];
  culled: boolean;
}

const BASE_USAGE = 0x10 | 0x04 | 0x01; // RENDER_ATTACHMENT | TEXTURE_BINDING | COPY_SRC

export class GraphError extends Error {}

const views = new WeakMap<GPUTexture, Map<number, GPUTextureView>>();

/** One view per texture and mip level, so bind groups cached by view stay valid while the pool reuses a texture. */
export function viewOf(texture: GPUTexture, mip?: number): GPUTextureView {
  let byMip = views.get(texture);
  if (!byMip) views.set(texture, (byMip = new Map()));
  const key = mip ?? -1;
  let view = byMip.get(key);
  if (!view) {
    view = mip === undefined ? texture.createView() : texture.createView({ baseMipLevel: mip, mipLevelCount: 1 });
    byMip.set(key, view);
  }
  return view;
}

export class RenderGraph {
  readonly pool: TexturePool;
  #width = 1;
  #height = 1;
  #textures = new Map<string, GraphTexture>();
  #passes: PassDesc[] = [];
  #compiled: CompiledPass[] = [];
  #live = new Map<string, GPUTexture>();

  constructor(private readonly device: GPUDevice) {
    this.pool = new TexturePool(device);
  }

  /** Starts declaring a frame of `width` x `height` pixels. */
  begin(width: number, height: number) {
    this.#width = Math.max(1, Math.round(width));
    this.#height = Math.max(1, Math.round(height));
    this.#textures = new Map();
    this.#passes = [];
    this.#compiled = [];
  }

  get width() {
    return this.#width;
  }

  get height() {
    return this.#height;
  }

  createTexture(name: string, desc: TextureDesc): string {
    if (this.#textures.has(name)) throw new GraphError(`The texture ${name} is declared twice`);
    const width = desc.width ?? Math.max(1, Math.round(this.#width * (desc.scale ?? 1)));
    const height = desc.height ?? Math.max(1, Math.round(this.#height * (desc.scale ?? 1)));
    const full = Math.floor(Math.log2(Math.max(width, height))) + 1;
    const mips = desc.mips === "full" ? full : Math.min(full, desc.mips ?? 1);
    this.#textures.set(name, { name, desc, width, height, mips, imported: null });
    return name;
  }

  /** A texture made outside the graph, such as the canvas's: never pooled. */
  importTexture(name: string, texture: GPUTexture, visual?: Visual): string {
    if (this.#textures.has(name)) throw new GraphError(`The texture ${name} is declared twice`);
    this.#textures.set(name, {
      name,
      desc: { format: texture.format, ...(visual ? { visual } : {}) },
      width: texture.width,
      height: texture.height,
      mips: texture.mipLevelCount,
      imported: texture,
    });
    return name;
  }

  addPass(pass: PassDesc) {
    this.#passes.push(pass);
  }

  info(name: string): GraphTexture {
    const t = this.#textures.get(name);
    if (!t) throw new GraphError(`No texture is called ${name}`);
    return t;
  }

  /** Culls passes nobody needs and checks the order of reads and writes. */
  compile(): readonly CompiledPass[] {
    const needed = new Set<string>();
    const keep = new Array<boolean>(this.#passes.length).fill(false);
    for (let i = this.#passes.length - 1; i >= 0; i--) {
      const p = this.#passes[i]!;
      if (p.output || p.writes.some((w) => needed.has(w))) {
        keep[i] = true;
        for (const r of p.reads) needed.add(r);
      }
    }
    const written = new Set<string>();
    for (const t of this.#textures.values()) if (t.imported) written.add(t.name);
    this.#compiled = this.#passes.map((p, i) => {
      for (const n of [...p.reads, ...p.writes]) this.info(n);
      if (keep[i]) {
        for (const r of p.reads) {
          if (!written.has(r)) throw new GraphError(`${p.name} reads ${r} before any pass writes it`);
        }
        for (const w of p.writes) written.add(w);
      }
      return { name: p.name, reads: p.reads, writes: p.writes, culled: !keep[i] };
    });
    return this.#compiled;
  }

  get passes(): readonly CompiledPass[] {
    return this.#compiled;
  }

  /** The textures the frame debugger can show, in the order the frame first writes them. */
  debuggable(): GraphTexture[] {
    const seen: GraphTexture[] = [];
    for (const p of this.#compiled) {
      for (const w of p.writes) {
        const t = this.#textures.get(w);
        if (!t?.desc.visual || (p.culled && !t.desc.debugOnly)) continue;
        if (!seen.includes(t)) seen.push(t);
      }
    }
    return seen;
  }

  execute(encoder: GPUCommandEncoder, timer: GpuTimer | null) {
    if (this.#compiled.length !== this.#passes.length) this.compile();
    const last = new Map<string, number>();
    this.#compiled.forEach((p, i) => {
      if (p.culled) return;
      for (const n of [...p.reads, ...p.writes]) last.set(n, i);
    });
    this.#live = new Map();
    this.#passes.forEach((pass, i) => {
      if (this.#compiled[i]!.culled) return;
      for (const w of pass.writes) this.#materialize(w);
      for (const r of pass.reads) this.#materialize(r);
      const ctx: PassContext = {
        encoder,
        width: this.#width,
        height: this.#height,
        texture: (n) => this.#get(n, pass.name),
        view: (n, mip) => viewOf(this.#get(n, pass.name), mip),
        timing: () => timer?.pass(pass.name) ?? {},
      };
      pass.run(ctx);
      for (const n of new Set([...pass.reads, ...pass.writes])) {
        if (last.get(n) !== i) continue;
        const t = this.#live.get(n);
        if (t && !this.#textures.get(n)?.imported) this.pool.release(t);
      }
    });
    this.pool.endFrame();
  }

  #materialize(name: string) {
    if (this.#live.has(name)) return;
    const t = this.info(name);
    const texture =
      t.imported ??
      this.pool.acquire(
        {
          width: t.width,
          height: t.height,
          format: t.desc.format,
          mips: t.mips,
          usage: BASE_USAGE | (t.desc.usage ?? 0),
        },
        name,
      );
    this.#live.set(name, texture);
  }

  #get(name: string, pass: string): GPUTexture {
    const t = this.#live.get(name);
    if (!t) throw new GraphError(`${pass} uses ${name}, which it did not declare`);
    return t;
  }

  destroy() {
    this.pool.destroy();
  }
}
