// Height fields: sampling, erosion and meshing. Thermal erosion lets slopes steeper than the angle of
// repose shed material downhill, which leaves talus aprons under cliffs; hydraulic erosion runs droplets
// over the surface (Beyer 2015): each picks up sediment where it speeds up and drops it where it slows,
// carving gullies and filling valley floors. `heightfieldMesh` triangulates the field on a grid that is
// dense in the middle and coarser toward the edges.

import { random } from "../noise";
import { GrowableF32, GrowableU32 } from "./growable";

export interface Heightfield {
  /** Samples on a side. */
  size: number;
  /** Metres the field spans on a side. */
  extent: number;
  /** World x, z of its centre. */
  centre: [number, number];
  /** Heights (world y), row by row: x fastest, then z. */
  data: Float32Array;
}

/** Metres between samples. */
export function spacingOf(hf: Heightfield): number {
  return hf.extent / (hf.size - 1);
}

/** The height at world `x`, `z`, bilinear, clamped at the edges. */
/**
 * Which samples of `hf` the open sea covers: those below `level` reached from the field's border
 * through samples below it, never entering `barrier(x, z)`. 255 where it does, 0 elsewhere.
 */
export function seaMask(hf: Heightfield, level: number, barrier: (x: number, z: number) => boolean): Uint8Array {
  const n = hf.size;
  const spacing = hf.extent / (n - 1);
  const mask = new Uint8Array(n * n);
  const queue = new Int32Array(n * n);
  let head = 0;
  let tail = 0;
  const open = (i: number, j: number) => {
    const k = j * n + i;
    if (mask[k] || hf.data[k]! >= level) return;
    if (barrier(hf.centre[0] + (i - (n - 1) / 2) * spacing, hf.centre[1] + (j - (n - 1) / 2) * spacing)) return;
    mask[k] = 255;
    queue[tail++] = k;
  };
  for (let i = 0; i < n; i++) {
    open(i, 0);
    open(i, n - 1);
    open(0, i);
    open(n - 1, i);
  }
  while (head < tail) {
    const k = queue[head++]!;
    const i = k % n;
    const j = (k - i) / n;
    if (i > 0) open(i - 1, j);
    if (i < n - 1) open(i + 1, j);
    if (j > 0) open(i, j - 1);
    if (j < n - 1) open(i, j + 1);
  }
  return mask;
}

export function heightAt(hf: Heightfield, x: number, z: number): number {
  const s = spacingOf(hf);
  const gx = Math.min(Math.max((x - hf.centre[0]) / s + (hf.size - 1) / 2, 0), hf.size - 1.0001);
  const gz = Math.min(Math.max((z - hf.centre[1]) / s + (hf.size - 1) / 2, 0), hf.size - 1.0001);
  const ix = Math.floor(gx);
  const iz = Math.floor(gz);
  const fx = gx - ix;
  const fz = gz - iz;
  const d = hf.data;
  const n = hf.size;
  const a = d[iz * n + ix]!;
  const b = d[iz * n + ix + 1]!;
  const c = d[(iz + 1) * n + ix]!;
  const e = d[(iz + 1) * n + ix + 1]!;
  return (a * (1 - fx) + b * fx) * (1 - fz) + (c * (1 - fx) + e * fx) * fz;
}

export interface ThermalOptions {
  iterations: number;
  /** The steepest stable slope, rise over run. */
  talus: number;
  /** Fraction of the excess moved per iteration, 0 to 0.5. */
  rate: number;
  /** Cells with a weight of 0 stay as they are; 1 erodes fully. */
  mask?: (x: number, z: number) => number;
}

export function thermalErosion(hf: Heightfield, o: ThermalOptions): void {
  const n = hf.size;
  const h = hf.data;
  const s = spacingOf(hf);
  const limit = [o.talus * s, o.talus * s * Math.SQRT2];
  const delta = new Float32Array(n * n);
  const weight = new Float32Array(n * n).fill(1);
  if (o.mask) {
    const half = (n - 1) / 2;
    for (let z = 0; z < n; z++) {
      for (let x = 0; x < n; x++) {
        weight[z * n + x] = o.mask(hf.centre[0] + (x - half) * s, hf.centre[1] + (z - half) * s);
      }
    }
  }
  for (let it = 0; it < o.iterations; it++) {
    delta.fill(0);
    for (let z = 1; z < n - 1; z++) {
      for (let x = 1; x < n - 1; x++) {
        const i = z * n + x;
        const w = weight[i]!;
        if (w <= 0) continue;
        const hi = h[i]!;
        let total = 0;
        let steepest = 0;
        for (let dz = -1; dz <= 1; dz++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dz === 0) continue;
            const d = hi - h[i + dz * n + dx]! - limit[dx !== 0 && dz !== 0 ? 1 : 0]!;
            if (d > 0) {
              total += d;
              steepest = Math.max(steepest, d);
            }
          }
        }
        if (total <= 0) continue;
        const moved = steepest * o.rate * w;
        for (let dz = -1; dz <= 1; dz++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dz === 0) continue;
            const j = i + dz * n + dx;
            const d = hi - h[j]! - limit[dx !== 0 && dz !== 0 ? 1 : 0]!;
            if (d > 0) delta[j] = delta[j]! + (moved * d) / total;
          }
        }
        delta[i] = delta[i]! - moved;
      }
    }
    for (let i = 0; i < n * n; i++) h[i] = h[i]! + delta[i]!;
  }
}

export interface HydraulicOptions {
  droplets: number;
  seed: number;
  /** Steps a droplet lives. */
  lifetime: number;
  /** How much a droplet keeps its direction, 0 to 1. */
  inertia: number;
  /** Sediment a droplet can carry per unit of speed, water and drop. */
  capacity: number;
  minCapacity: number;
  /** Fractions of the excess or the shortfall deposited or eroded per step. */
  deposition: number;
  erosion: number;
  evaporation: number;
  gravity: number;
  /** Cells around a droplet that it erodes. */
  radius: number;
  /** Where droplets may start (weight 0 to 1); they also stop below `floor`. */
  start?: (x: number, z: number) => number;
  floor?: number;
}

export function hydraulicErosion(hf: Heightfield, o: HydraulicOptions): void {
  const n = hf.size;
  const h = hf.data;
  const s = spacingOf(hf);
  const half = (n - 1) / 2;
  const rnd = random(o.seed);
  const brush: { dx: number; dz: number; w: number }[] = [];
  let brushSum = 0;
  const r = Math.max(1, Math.round(o.radius));
  for (let dz = -r; dz <= r; dz++) {
    for (let dx = -r; dx <= r; dx++) {
      const d = Math.hypot(dx, dz);
      if (d > r) continue;
      const w = 1 - d / (r + 1);
      brush.push({ dx, dz, w });
      brushSum += w;
    }
  }
  for (const b of brush) b.w /= brushSum;
  const floor = o.floor ?? -Infinity;

  const sample = (x: number, z: number) => {
    const ix = Math.floor(x);
    const iz = Math.floor(z);
    const fx = x - ix;
    const fz = z - iz;
    const i = iz * n + ix;
    const a = h[i]!;
    const b = h[i + 1]!;
    const c = h[i + n]!;
    const d = h[i + n + 1]!;
    return {
      height: (a * (1 - fx) + b * fx) * (1 - fz) + (c * (1 - fx) + d * fx) * fz,
      gx: (b - a) * (1 - fz) + (d - c) * fz,
      gz: (c - a) * (1 - fx) + (d - b) * fx,
    };
  };

  for (let k = 0; k < o.droplets; k++) {
    let x = 1 + rnd() * (n - 3);
    let z = 1 + rnd() * (n - 3);
    if (o.start && rnd() > o.start(hf.centre[0] + (x - half) * s, hf.centre[1] + (z - half) * s)) continue;
    let dirX = 0;
    let dirZ = 0;
    let speed = 1;
    let water = 1;
    let sediment = 0;
    for (let life = 0; life < o.lifetime; life++) {
      const ix = Math.floor(x);
      const iz = Math.floor(z);
      const fx = x - ix;
      const fz = z - iz;
      const here = sample(x, z);
      dirX = dirX * o.inertia - here.gx * (1 - o.inertia);
      dirZ = dirZ * o.inertia - here.gz * (1 - o.inertia);
      const len = Math.hypot(dirX, dirZ);
      if (len < 1e-9) break;
      dirX /= len;
      dirZ /= len;
      x += dirX;
      z += dirZ;
      if (x < 1 || z < 1 || x >= n - 2 || z >= n - 2) break;
      const dh = sample(x, z).height - here.height;
      const cap = Math.max(-dh * speed * water * o.capacity, o.minCapacity);
      const i = iz * n + ix;
      if (sediment > cap || dh > 0 || here.height < floor) {
        const drop = here.height < floor ? sediment : dh > 0 ? Math.min(dh, sediment) : (sediment - cap) * o.deposition;
        sediment -= drop;
        h[i] = h[i]! + drop * (1 - fx) * (1 - fz);
        h[i + 1] = h[i + 1]! + drop * fx * (1 - fz);
        h[i + n] = h[i + n]! + drop * (1 - fx) * fz;
        h[i + n + 1] = h[i + n + 1]! + drop * fx * fz;
        if (here.height < floor) break;
      } else {
        const take = Math.min((cap - sediment) * o.erosion, -dh);
        for (const b of brush) {
          const bx = ix + b.dx;
          const bz = iz + b.dz;
          if (bx < 0 || bz < 0 || bx >= n || bz >= n) continue;
          const j = bz * n + bx;
          const amount = Math.min(take * b.w, h[j]! - floor);
          if (amount <= 0) continue;
          h[j] = h[j]! - amount;
          sediment += amount;
        }
      }
      speed = Math.sqrt(Math.max(0, speed * speed - dh * o.gravity));
      water *= 1 - o.evaporation;
    }
  }
}

export interface GridMeshOptions {
  /** Cells on a side of the grid. */
  cells: number;
  /** World x, z of the grid's centre and its half size. */
  centre: [number, number];
  half: number;
  /** Share of the grid's span spent evenly, 0 to 1: lower puts more of the vertices in the middle. */
  linear: number;
  /** Whether to keep a triangle, given its three corners (x, y, z each). */
  keep?: (a: number[], b: number[], c: number[]) => boolean;
  /** Moves a vertex up or down from the field (m). */
  lift?: (x: number, z: number) => number;
  /** Cells on a side of a chunk: triangles come out chunk by chunk. */
  tile: number;
}

/**
 * A triangle mesh of `hf` on a grid that is densest in its middle: positions, indices and the index range
 * of each chunk of `tile` x `tile` cells; unused vertices are dropped.
 */
export function heightfieldMesh(
  hf: Heightfield,
  o: GridMeshOptions,
): { positions: Float32Array; indices: Uint32Array; chunks: { first: number; count: number }[] } {
  const n = o.cells + 1;
  const coord = (i: number) => {
    const u = (i / o.cells) * 2 - 1;
    return o.half * (o.linear * u + (1 - o.linear) * u * u * u);
  };
  const xs = Array.from({ length: n }, (_, i) => o.centre[0] + coord(i));
  const zs = Array.from({ length: n }, (_, i) => o.centre[1] + coord(i));
  const all = new Float32Array(n * n * 3);
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const x = xs[i]!;
      const z = zs[j]!;
      all.set([x, heightAt(hf, x, z) + (o.lift?.(x, z) ?? 0), z], (j * n + i) * 3);
    }
  }
  const remap = new Int32Array(n * n).fill(-1);
  const positions = new GrowableF32();
  const indices = new GrowableU32();
  const vertex = (k: number) => {
    let r = remap[k]!;
    if (r < 0) {
      r = remap[k] = positions.length / 3;
      positions.push3(all[k * 3]!, all[k * 3 + 1]!, all[k * 3 + 2]!);
    }
    return r;
  };
  const p = (k: number) => [all[k * 3]!, all[k * 3 + 1]!, all[k * 3 + 2]!];
  const chunks: { first: number; count: number }[] = [];
  for (let tj = 0; tj < o.cells; tj += o.tile) {
    for (let ti = 0; ti < o.cells; ti += o.tile) {
      const first = indices.length;
      for (let j = tj; j < Math.min(o.cells, tj + o.tile); j++) {
        for (let i = ti; i < Math.min(o.cells, ti + o.tile); i++) {
          const a = j * n + i;
          const b = a + 1;
          const c = a + n;
          const d = c + 1;
          // Counter-clockwise seen from above (+y).
          for (const [t0, t1, t2] of [
            [a, c, b],
            [b, c, d],
          ] as const) {
            if (o.keep && !o.keep(p(t0), p(t1), p(t2))) continue;
            indices.push3(vertex(t0), vertex(t1), vertex(t2));
          }
        }
      }
      if (indices.length > first) chunks.push({ first, count: indices.length - first });
    }
  }
  return { positions: positions.take(), indices: indices.take(), chunks };
}
