/** What a transient texture is: the pool hands out any free texture with the same key. */
export interface TextureKey {
  width: number;
  height: number;
  format: GPUTextureFormat;
  mips: number;
  usage: number;
}

const keyOf = (k: TextureKey) => `${k.format}:${k.width}x${k.height}:${k.mips}:${k.usage}`;

interface Entry {
  texture: GPUTexture;
  key: string;
  idle: number;
}

/**
 * Textures reused from frame to frame. `acquire` returns a free texture of that shape, or makes one;
 * `release` returns it for a later acquire in the same frame (aliasing) or the next. Textures left idle
 * for `keepFrames` frames are destroyed.
 */
export class TexturePool {
  readonly #free = new Map<string, Entry[]>();
  readonly #busy = new Set<Entry>();
  readonly #byTexture = new Map<GPUTexture, Entry>();
  #made = 0;

  constructor(
    private readonly device: GPUDevice,
    private readonly keepFrames = 3,
  ) {}

  acquire(k: TextureKey, label: string): GPUTexture {
    const key = keyOf(k);
    const list = this.#free.get(key);
    const reused = list?.pop();
    if (reused) {
      reused.idle = 0;
      this.#busy.add(reused);
      return reused.texture;
    }
    const texture = this.device.createTexture({
      label,
      size: { width: k.width, height: k.height },
      format: k.format,
      mipLevelCount: k.mips,
      usage: k.usage,
    });
    const entry: Entry = { texture, key, idle: 0 };
    this.#busy.add(entry);
    this.#byTexture.set(texture, entry);
    this.#made++;
    return texture;
  }

  release(texture: GPUTexture) {
    const entry = this.#byTexture.get(texture);
    if (!entry || !this.#busy.delete(entry)) return;
    let list = this.#free.get(entry.key);
    if (!list) this.#free.set(entry.key, (list = []));
    list.push(entry);
  }

  /** Ends a frame: ages the free textures and destroys the ones unused for too long. */
  endFrame() {
    for (const [key, list] of this.#free) {
      const kept = list.filter((e) => {
        if (++e.idle <= this.keepFrames) return true;
        e.texture.destroy();
        this.#byTexture.delete(e.texture);
        return false;
      });
      if (kept.length) this.#free.set(key, kept);
      else this.#free.delete(key);
    }
  }

  /** Textures made since the pool was created: steady once the frame's shape stops changing. */
  get made(): number {
    return this.#made;
  }

  get live(): number {
    return this.#byTexture.size;
  }

  destroy() {
    for (const e of this.#byTexture.values()) e.texture.destroy();
    this.#byTexture.clear();
    this.#free.clear();
    this.#busy.clear();
  }
}
