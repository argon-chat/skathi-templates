// The bake cache on disk, used from the scene worker. It lives in the app's cache folder, which the system
// or the user may empty at any time: losing it costs one rebake. It cleans itself: one entry per scene and
// kind (a new one replaces the old), files of another bake version or not used for two weeks go, and the
// folder stays under a size cap, least recently used first.

import { dirs, fs, Path } from "skathi:fs";
import {
  BAKE_VERSION,
  decodeProduct,
  encodeProduct,
  parseEntryName,
  type Product,
  type ProductFormat,
} from "./bake-format";

const MAX_BYTES = 1024 * 2 ** 20;
const MAX_IDLE_MS = 14 * 24 * 3600 * 1000;
const INDEX = "index.json";

export class BakeCache {
  readonly dir = Path.join(dirs.cache, "bakes");
  #used: Record<string, number> | null = null;

  async #index(): Promise<Record<string, number>> {
    if (this.#used) return this.#used;
    let used: Record<string, number> = {};
    try {
      const parsed: unknown = JSON.parse(await fs.readText(Path.join(this.dir, INDEX)));
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) if (typeof v === "number") used[k] = v;
      }
    } catch {
      used = {};
    }
    this.#used = used;
    return used;
  }

  async #saveIndex() {
    const used = await this.#index();
    await fs.createDir(this.dir, { recursive: true });
    await fs.write(Path.join(this.dir, INDEX), JSON.stringify(used), { atomic: true });
  }

  /** The product stored under `name`, or null when it is missing or does not check out (it is then removed). */
  async read(
    name: string,
    expect: { format: ProductFormat; size?: [number, number, number] },
  ): Promise<Product | null> {
    const path = Path.join(this.dir, name);
    let file: Uint8Array;
    try {
      file = await fs.readBytes(path);
    } catch {
      return null;
    }
    const product = decodeProduct(file, expect);
    if (!product) {
      await fs.remove(path, { missingOk: true }).catch(() => {});
      return null;
    }
    (await this.#index())[name] = Date.now();
    await this.#saveIndex().catch(() => {});
    return product;
  }

  /** Stores a product, replacing every other entry of the same scene and kind. */
  async write(name: string, product: Product) {
    const parsed = parseEntryName(name);
    await fs.createDir(this.dir, { recursive: true });
    await fs.write(Path.join(this.dir, name), encodeProduct(product), { atomic: true });
    const used = await this.#index();
    used[name] = Date.now();
    for (const entry of await this.#entries()) {
      const other = parseEntryName(entry.name);
      if (entry.name !== name && parsed && other && other.scene === parsed.scene && other.kind === parsed.kind) {
        await this.#drop(entry.name);
      }
    }
    await this.sweep();
  }

  async #entries(): Promise<{ name: string; size: number }[]> {
    let listed: { name: string; path: string; kind: string }[];
    try {
      listed = await fs.list(this.dir);
    } catch {
      return [];
    }
    const out: { name: string; size: number }[] = [];
    for (const e of listed) {
      if (e.kind !== "file" || e.name === INDEX) continue;
      const info = await fs.stat(e.path).catch(() => null);
      out.push({ name: e.name, size: info?.size ?? 0 });
    }
    return out;
  }

  async #drop(name: string) {
    await fs.remove(Path.join(this.dir, name), { missingOk: true }).catch(() => {});
    const used = await this.#index();
    delete used[name];
  }

  /** Removes what is not ours or not current, what has not been used for a while, and the oldest past the cap. */
  async sweep() {
    const used = await this.#index();
    const now = Date.now();
    const kept: { name: string; size: number; at: number }[] = [];
    for (const e of await this.#entries()) {
      const parsed = parseEntryName(e.name);
      const at = used[e.name] ?? 0;
      if (!parsed || parsed.version !== BAKE_VERSION || now - at > MAX_IDLE_MS) await this.#drop(e.name);
      else kept.push({ ...e, at });
    }
    kept.sort((a, b) => b.at - a.at);
    let total = 0;
    for (const e of kept) {
      total += e.size;
      if (total > MAX_BYTES) await this.#drop(e.name);
    }
    const names = new Set<string>();
    for (const e of kept) names.add(e.name);
    for (const name of Object.keys(used)) if (!names.has(name)) delete used[name];
    await this.#saveIndex().catch(() => {});
  }

  /** Bytes the cache holds now. */
  async size(): Promise<number> {
    return (await this.#entries()).reduce((n, e) => n + e.size, 0);
  }

  /** Empties the cache; answers the bytes freed. */
  async clear(): Promise<number> {
    const freed = await this.size();
    await fs.remove(this.dir, { recursive: true, missingOk: true });
    this.#used = {};
    return freed;
  }
}
