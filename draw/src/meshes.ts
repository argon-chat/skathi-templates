import { type Bounds, Mesh, tessellatePages, VERTEX_BYTES } from "./ink";
import type { Stroke } from "./model";

interface Cached {
  vertices: number;
  bounds: Bounds;
  copyTo(destination: Uint8Array, from: number, to: number, offset: number): void;
}

const CPU_CACHE_BYTES = 176 * 1024 * 1024;
interface CacheSlot {
  bytes?: Uint8Array;
}
interface MeshPage {
  end: number;
  slot: CacheSlot;
  rebuild: (target: Mesh) => void;
}
const meshes = new WeakMap<Stroke, Cached>();
// Slots held here contain only bytes, so the LRU never retains discarded strokes or their rebuild functions.
const recent = new Set<CacheSlot>();
let retainedBytes = 0;

const scratch = new Mesh(1 << 16);

function retain(slot: CacheSlot, bytes: Uint8Array) {
  if (!bytes.length || bytes.length > CPU_CACHE_BYTES) return;
  while (retainedBytes + bytes.length > CPU_CACHE_BYTES || recent.size >= 32000) {
    const oldest = recent.values().next().value;
    if (!oldest) break;
    retainedBytes -= oldest.bytes!.length;
    delete oldest.bytes;
    recent.delete(oldest);
  }
  retainedBytes += bytes.length;
  recent.add(slot);
  slot.bytes = bytes;
}

function pageBytes(page: MeshPage) {
  if (page.slot.bytes) {
    recent.delete(page.slot);
    recent.add(page.slot);
    return page.slot.bytes;
  }
  page.rebuild(scratch);
  const bytes = scratch.view().slice();
  retain(page.slot, bytes);
  return bytes;
}

/** Cache independently recoverable geometry pages; a single long stroke can exceed the entire cache. */
export function meshOf(stroke: Stroke): Cached {
  const existing = meshes.get(stroke);
  if (existing) return existing;
  const pages: MeshPage[] = [];
  let vertices = 0;
  const bounds = tessellatePages(stroke, scratch, (rebuild) => {
    if (!scratch.count) return;
    vertices += scratch.count;
    const slot: CacheSlot = {};
    retain(slot, scratch.view().slice());
    pages.push({ end: vertices, slot, rebuild });
  });
  const mesh: Cached = {
    bounds,
    vertices,
    copyTo(destination, from, to, offset) {
      let lo = 0,
        hi = pages.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (pages[mid]!.end <= from) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; from < to; i++) {
        const page = pages[i]!,
          start = i ? pages[i - 1]!.end : 0,
          end = Math.min(to, page.end);
        destination.set(
          pageBytes(page).subarray((from - start) * VERTEX_BYTES, (end - start) * VERTEX_BYTES),
          offset * VERTEX_BYTES,
        );
        offset += end - from;
        from = end;
      }
    },
  };
  meshes.set(stroke, mesh);
  return mesh;
}
