import type { Vec3 } from "../gfx/math";
import type { Box, SceneId, Terrain } from "./spec";

export interface BakeRequest {
  id: number;
  scene: SceneId;
  /** Bake again even when the cache has it. */
  force: boolean;
  terrain: Terrain;
  /** Node spacing of the detailed meshes and of the collision volume (m). */
  meshCell: number;
  volumeCell: number;
  /** Texels on a side of each surface texture. */
  textureSize: number;
  fill: {
    boxes: Box[];
    /** World position of grid node (0, 0, 0) and the cell size (m). */
    domainMin: Vec3;
    cell: number;
    /** Grid nodes on each axis; particles stay `margin` cells inside. */
    grid: Vec3;
    margin: number;
    /** Particles per cell at rest. */
    density: number;
    capacity: number;
    temperature: number;
  };
}

/** A mesh as `encodeMesh` lays it out. */
export interface MeshBytes {
  size: [number, number, number];
  bytes: ArrayBuffer;
}

export interface BakeResult {
  id: number;
  /** The collision volume: voxels on each axis, and the box its texels span (texel centres on the nodes). */
  size: Vec3;
  volumeMin: Vec3;
  volumeMax: Vec3;
  /** The distance volume as r16float texels, x fastest. */
  sdf: ArrayBuffer;
  /** The height field as float32 samples, x fastest. */
  heights: ArrayBuffer;
  /** Where the open sea is drawn: one byte per height sample, 255 for sea. */
  sea: ArrayBuffer;
  /** The detailed meshes of the near box, and the land around it. */
  near: MeshBytes;
  far: MeshBytes;
  /** Particle seeds: x, y, z in cells and temperature, four floats each. */
  seeds: ArrayBuffer;
  count: number;
  /** The surface textures: each layer's rgba8 texels and mips (`withMips` in the worker). */
  surfaces: { size: number; levels: number; texels: ArrayBuffer };
  /** Milliseconds each product took, from the cache or baked. */
  timings: Record<string, number>;
  /** Which products came from the cache. */
  cached: Record<string, boolean>;
  cacheBytes: number;
  cacheDir: string;
}

export interface BakeProgress {
  id: number;
  stage: string;
  /** 0 to 1. */
  fraction: number;
}

export type BakeMessage = BakeRequest | { id: number; clear: true };

export type BakeReply = BakeResult | BakeProgress | { id: number; error: string } | { id: number; cleared: number };

const scratchFloat = new Float32Array(1);
const scratchBits = new Uint32Array(scratchFloat.buffer);

/** A float as the 16 bits of a half float, rounded to nearest. */
export function toHalf(value: number): number {
  scratchFloat[0] = value;
  const x = scratchBits[0]!;
  const sign = (x >>> 16) & 0x8000;
  let exp = ((x >>> 23) & 0xff) - 127 + 15;
  let mant = x & 0x7fffff;
  if (((x >>> 23) & 0xff) === 0xff) return sign | 0x7c00 | (mant ? 0x200 : 0);
  if (exp >= 0x1f) return sign | 0x7c00;
  if (exp <= 0) {
    if (exp < -10) return sign;
    mant |= 0x800000;
    const shift = 14 - exp;
    const half = mant >>> shift;
    const rest = mant & ((1 << shift) - 1);
    const mid = 1 << (shift - 1);
    return sign | (half + (rest > mid || (rest === mid && half & 1) ? 1 : 0));
  }
  const rounded = mant + 0xfff + ((mant >>> 13) & 1);
  if (rounded & 0x800000) {
    mant = 0;
    exp++;
    if (exp >= 0x1f) return sign | 0x7c00;
  } else mant = rounded;
  return sign | (exp << 10) | (mant >>> 13);
}

/** The float a half float's 16 bits stand for. */
export function fromHalf(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1;
  const exp = (bits >> 10) & 0x1f;
  const mant = bits & 0x3ff;
  if (exp === 0) return sign * mant * 2 ** -24;
  if (exp === 0x1f) return mant ? NaN : sign * Infinity;
  return sign * (1 + mant / 1024) * 2 ** (exp - 15);
}

/** Trilinear sample of a volume of `size` voxels spanning `min`..`max` (texel centres inset by half a voxel), at world point `p`. */
export function sampleVolume(values: Float32Array, size: Vec3, min: Vec3, max: Vec3, p: Vec3): number {
  const [nx, ny, nz] = size;
  const c = [0, 1, 2].map((i) => ((p[i]! - min[i]!) / (max[i]! - min[i]!)) * size[i]! - 0.5) as Vec3;
  const i0 = c.map((v, i) => Math.min(Math.max(Math.floor(v), 0), size[i]! - 2)) as Vec3;
  const t = c.map((v, i) => Math.min(Math.max(v - i0[i]!, 0), 1)) as Vec3;
  const at = (x: number, y: number, z: number) => values[(z * ny + y) * nx + x]!;
  let sum = 0;
  for (let k = 0; k < 8; k++) {
    const dx = k & 1;
    const dy = (k >> 1) & 1;
    const dz = (k >> 2) & 1;
    const w = (dx ? t[0] : 1 - t[0]) * (dy ? t[1] : 1 - t[1]) * (dz ? t[2] : 1 - t[2]);
    sum += w * at(i0[0] + dx, i0[1] + dy, i0[2] + dz);
  }
  return sum;
}

/** Particles on a jittered lattice inside `boxes`, clear of the solid, in grid cells. */
export function fillParticles(
  distances: Float32Array,
  size: Vec3,
  boundsMin: Vec3,
  boundsMax: Vec3,
  fill: BakeRequest["fill"],
): { seeds: Float32Array; count: number } {
  const spacing = fill.cell / Math.cbrt(fill.density);
  const out = new Float32Array(fill.capacity * 4);
  let count = 0;
  let state = 0x9e3779b9;
  const random = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 0) / 0x100000000) * 2 - 1;
  };
  for (const box of fill.boxes) {
    for (let z = box.min[2] + spacing / 2; z < box.max[2]; z += spacing) {
      for (let y = box.min[1] + spacing / 2; y < box.max[1]; y += spacing) {
        for (let x = box.min[0] + spacing / 2; x < box.max[0]; x += spacing) {
          if (count >= fill.capacity) return { seeds: out, count };
          const p: Vec3 = [x + random() * spacing * 0.25, y + random() * spacing * 0.25, z + random() * spacing * 0.25];
          const cells = p.map((v, i) => (v - fill.domainMin[i]!) / fill.cell) as Vec3;
          if (cells.some((v, i) => v < fill.margin || v > fill.grid[i]! - 1 - fill.margin)) continue;
          if (sampleVolume(distances, size, boundsMin, boundsMax, p) < fill.cell * 0.6) continue;
          out.set([...cells, fill.temperature], count * 4);
          count++;
        }
      }
    }
  }
  return { seeds: out, count };
}
