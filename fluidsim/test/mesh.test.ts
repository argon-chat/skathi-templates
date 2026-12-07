import { expect, test } from "bun:test";
import { redistance } from "../src/gfx/mesh/distance";
import { GrowableF32, GrowableU32 } from "../src/gfx/mesh/growable";
import { surfaceNets, type Int3 } from "../src/gfx/mesh/isosurface";

const BLOCK = 12;
const CELL = 0.1;
const RADIUS = 0.83;

/** A sphere at the origin meshed as two blocks side by side along x, each with its one-node apron. */
function sphere() {
  const out = { positions: new GrowableF32(), indices: new GrowableU32() };
  const dims: Int3 = [BLOCK + 2, 2 * BLOCK + 2, 2 * BLOCK + 2];
  for (const bx of [0, 1]) {
    const origin: [number, number, number] = [(bx * BLOCK - 1) * CELL - BLOCK * CELL, -(BLOCK + 1) * CELL, -(BLOCK + 1) * CELL];
    const values = new Float32Array(dims[0] * dims[1] * dims[2]);
    for (let z = 0; z < dims[2]; z++)
      for (let y = 0; y < dims[1]; y++)
        for (let x = 0; x < dims[0]; x++) {
          const p = [origin[0] + x * CELL, origin[1] + y * CELL, origin[2] + z * CELL];
          values[x + dims[0] * (y + dims[1] * z)] = Math.hypot(p[0]!, p[1]!, p[2]!) - RADIUS;
        }
    surfaceNets({ values, dims, origin, cell: CELL }, { lo: [1, 1, 1], hi: [BLOCK + 1, 2 * BLOCK + 1, 2 * BLOCK + 1] }, out);
  }
  return { positions: out.positions.take(), indices: out.indices.take() };
}

test("surface nets close a surface split across blocks, wound outward, on the surface", () => {
  const { positions, indices } = sphere();
  expect(indices.length).toBeGreaterThan(300);
  const key = (i: number) => [0, 1, 2].map((a) => Math.round(positions[i * 3 + a]! * 1e4)).join(",");
  const edges = new Map<string, number>();
  for (let t = 0; t < indices.length; t += 3) {
    const v = [0, 1, 2].map((k) => indices[t + k]!);
    const p = v.map((i) => [positions[i * 3]!, positions[i * 3 + 1]!, positions[i * 3 + 2]!]);
    const [a, b, c] = p as [number[], number[], number[]];
    const u = [b[0]! - a[0]!, b[1]! - a[1]!, b[2]! - a[2]!];
    const w = [c[0]! - a[0]!, c[1]! - a[1]!, c[2]! - a[2]!];
    const n = [u[1]! * w[2]! - u[2]! * w[1]!, u[2]! * w[0]! - u[0]! * w[2]!, u[0]! * w[1]! - u[1]! * w[0]!];
    const centroid = [0, 1, 2].map((k) => (a[k]! + b[k]! + c[k]!) / 3);
    expect(n[0]! * centroid[0]! + n[1]! * centroid[1]! + n[2]! * centroid[2]!).toBeGreaterThan(0);
    for (let k = 0; k < 3; k++) {
      const e = [key(v[k]!), key(v[(k + 1) % 3]!)].sort().join("|");
      edges.set(e, (edges.get(e) ?? 0) + 1);
    }
  }
  for (const count of edges.values()) expect(count).toBe(2);
  for (let i = 0; i < positions.length; i += 3) {
    expect(Math.abs(Math.hypot(positions[i]!, positions[i + 1]!, positions[i + 2]!) - RADIUS)).toBeLessThan(CELL * 0.25);
  }
});

test("redistancing turns a steep field into distances", () => {
  const dims: Int3 = [6, 20, 6];
  const spacing = 0.1;
  const field = new Float32Array(dims[0] * dims[1] * dims[2]);
  for (let z = 0; z < dims[2]; z++)
    for (let y = 0; y < dims[1]; y++)
      for (let x = 0; x < dims[0]; x++) field[x + dims[0] * (y + dims[1] * z)] = 5 * (y * spacing - 0.93);
  const d = redistance(field, dims, spacing);
  for (let y = 0; y < dims[1]; y++) {
    const want = y * spacing - 0.93;
    expect(Math.abs(d[2 + dims[0] * (y + dims[1] * 2)]! - want)).toBeLessThan(spacing * 0.1 + Math.abs(want) * 0.02);
  }
});
