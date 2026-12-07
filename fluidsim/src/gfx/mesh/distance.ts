// Redistancing: turns a sampled implicit field (negative inside, but not a true distance: noise, steps
// and blends stretch it) into a signed distance field with the same zero set. Voxels next to the surface
// take their distance from the field divided by its gradient; a two-pass chamfer sweep over the 26
// neighbours carries it to the rest, within a few percent of the Euclidean distance.

import type { Int3 } from "./isosurface";

/** The signed distance (in the units of `spacing`) at every voxel of a field of `dims` voxels, x fastest. */
export function redistance(field: Float32Array, dims: Int3, spacing: number): Float32Array {
  const [nx, ny, nz] = dims;
  const sy = nx;
  const sz = nx * ny;
  const count = nx * ny * nz;
  const out = new Float32Array(count).fill(Infinity);
  const inside = new Uint8Array(count);
  for (let i = 0; i < count; i++) inside[i] = field[i]! < 0 ? 1 : 0;

  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const i = x + y * sy + z * sz;
        const s = inside[i]!;
        const near =
          (x > 0 && inside[i - 1] !== s) ||
          (x < nx - 1 && inside[i + 1] !== s) ||
          (y > 0 && inside[i - sy] !== s) ||
          (y < ny - 1 && inside[i + sy] !== s) ||
          (z > 0 && inside[i - sz] !== s) ||
          (z < nz - 1 && inside[i + sz] !== s);
        if (!near) continue;
        const g = (c: number, n: number, stride: number) => {
          const back = c > 0 ? stride : 0;
          const ahead = c < n - 1 ? stride : 0;
          const span = (back + ahead) / stride;
          return span > 0 ? (field[i + ahead]! - field[i - back]!) / (span * spacing) : 0;
        };
        const gx = g(x, nx, 1);
        const gy = g(y, ny, sy);
        const gz = g(z, nz, sz);
        const len = Math.max(Math.hypot(gx, gy, gz), 1e-6);
        out[i] = Math.min(Math.abs(field[i]!) / len, spacing);
      }
    }
  }

  const d1 = spacing;
  const d2 = spacing * Math.SQRT2;
  const d3 = spacing * Math.sqrt(3);
  const relax = (i: number, j: number, w: number) => {
    const v = out[j]! + w;
    if (v < out[i]!) out[i] = v;
  };
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const i = x + y * sy + z * sz;
        for (let dz = -1; dz <= 0; dz++) {
          if (z + dz < 0) continue;
          for (let dy = -1; dy <= 1; dy++) {
            if (y + dy < 0 || y + dy >= ny) continue;
            for (let dx = -1; dx <= 1; dx++) {
              if (dz === 0 && (dy > 0 || (dy === 0 && dx >= 0))) continue;
              if (x + dx < 0 || x + dx >= nx) continue;
              const n = Math.abs(dx) + Math.abs(dy) + Math.abs(dz);
              relax(i, i + dx + dy * sy + dz * sz, n === 1 ? d1 : n === 2 ? d2 : d3);
            }
          }
        }
      }
    }
  }
  for (let z = nz - 1; z >= 0; z--) {
    for (let y = ny - 1; y >= 0; y--) {
      for (let x = nx - 1; x >= 0; x--) {
        const i = x + y * sy + z * sz;
        for (let dz = 0; dz <= 1; dz++) {
          if (z + dz >= nz) continue;
          for (let dy = -1; dy <= 1; dy++) {
            if (y + dy < 0 || y + dy >= ny) continue;
            for (let dx = -1; dx <= 1; dx++) {
              if (dz === 0 && (dy < 0 || (dy === 0 && dx <= 0))) continue;
              if (x + dx < 0 || x + dx >= nx) continue;
              const n = Math.abs(dx) + Math.abs(dy) + Math.abs(dz);
              relax(i, i + dx + dy * sy + dz * sz, n === 1 ? d1 : n === 2 ? d2 : d3);
            }
          }
        }
      }
    }
  }
  for (let i = 0; i < count; i++) {
    const d = Number.isFinite(out[i]!) ? out[i]! : spacing * (nx + ny + nz);
    out[i] = inside[i] ? -d : d;
  }
  return out;
}
