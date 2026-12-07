// Isosurface extraction from a sampled scalar field (negative inside): naive surface nets with
// feature-aware vertex placement. One vertex per cell the surface crosses, one quad per crossed edge.
// Each vertex starts at the mean of its edge crossings and is then pulled toward the point that best
// fits the planes through those crossings (the quadric error of dual contouring, minimised by a few
// projection steps and clamped to the cell), so creases and corners of the field stay sharp instead of
// being rounded off to the cell size. A large field is sampled in blocks that overlap by one node on each
// side; a block emits only the quads of the edges it owns, so blocks join without gaps or duplicates.

import { GrowableF32, GrowableU32 } from "./growable";

export type Int3 = [number, number, number];

export interface SampledBlock {
  /** Field values at the block's nodes, x fastest. */
  values: Float32Array;
  /** Nodes on each axis. */
  dims: Int3;
  /** World position of node (0, 0, 0). */
  origin: [number, number, number];
  /** Distance between nodes. */
  cell: number;
}

export interface MeshOut {
  positions: GrowableF32;
  indices: GrowableU32;
}

const CORNERS: Int3[] = [
  [0, 0, 0],
  [1, 0, 0],
  [0, 1, 0],
  [1, 1, 0],
  [0, 0, 1],
  [1, 0, 1],
  [0, 1, 1],
  [1, 1, 1],
];
const EDGES: [number, number][] = [
  [0, 1],
  [2, 3],
  [4, 5],
  [6, 7],
  [0, 2],
  [1, 3],
  [4, 6],
  [5, 7],
  [0, 4],
  [1, 5],
  [2, 6],
  [3, 7],
];

const RELAX_STEPS = 8;

/** Reused scratch, so a long run of blocks allocates nothing per block. */
class Scratch {
  cellVertex = new Int32Array(0);
  px = new Float64Array(12);
  py = new Float64Array(12);
  pz = new Float64Array(12);
  nx = new Float64Array(12);
  ny = new Float64Array(12);
  nz = new Float64Array(12);

  ensure(cells: number) {
    if (this.cellVertex.length < cells) this.cellVertex = new Int32Array(cells);
  }
}
const scratch = new Scratch();
const grad = new Float64Array(3);

/**
 * The trilinear gradient of a cell's eight corner values at (u, v, w) inside it. It reads nothing
 * outside the cell, so two blocks sharing the cell place its vertex identically.
 */
function cellGradient(c: Float64Array, u: number, v: number, w: number) {
  const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
  const at = (i: number) => c[i]!;
  grad[0] = lerp(lerp(at(1) - at(0), at(3) - at(2), v), lerp(at(5) - at(4), at(7) - at(6), v), w);
  grad[1] = lerp(lerp(at(2) - at(0), at(3) - at(1), u), lerp(at(6) - at(4), at(7) - at(5), u), w);
  grad[2] = lerp(lerp(at(4) - at(0), at(5) - at(1), u), lerp(at(6) - at(2), at(7) - at(3), u), v);
}

/**
 * Extracts the surface of one block into `out`. `own` is the half-open range of nodes, in block
 * coordinates, whose outgoing edges this block owns; it must start at 1 or more on each axis, since a
 * quad needs the cells on both sides of its edge.
 */
export function surfaceNets(block: SampledBlock, own: { lo: Int3; hi: Int3 }, out: MeshOut): void {
  const { values, dims, origin, cell } = block;
  const [sx, sy, sz] = dims;
  const strideY = sx;
  const strideZ = sx * sy;
  const cx = sx - 1;
  const cy = sy - 1;
  const cz = sz - 1;
  const cellCount = cx * cy * cz;
  scratch.ensure(cellCount);
  const cellVertex = scratch.cellVertex;
  cellVertex.fill(-1, 0, cellCount);
  const { px, py, pz, nx, ny, nz } = scratch;
  const at = (x: number, y: number, z: number) => values[x + y * strideY + z * strideZ]!;
  const zLo = Math.max(0, own.lo[2] - 1);
  const yLo = Math.max(0, own.lo[1] - 1);
  const xLo = Math.max(0, own.lo[0] - 1);
  const zHi = Math.min(cz, own.hi[2]);
  const yHi = Math.min(cy, own.hi[1]);
  const xHi = Math.min(cx, own.hi[0]);
  const corner = new Float64Array(8);
  for (let z = zLo; z < zHi; z++) {
    for (let y = yLo; y < yHi; y++) {
      for (let x = xLo; x < xHi; x++) {
        let mask = 0;
        for (let c = 0; c < 8; c++) {
          const o = CORNERS[c]!;
          const v = at(x + o[0], y + o[1], z + o[2]);
          corner[c] = v;
          if (v < 0) mask |= 1 << c;
        }
        if (mask === 0 || mask === 255) continue;
        let count = 0;
        let mx = 0;
        let my = 0;
        let mz = 0;
        for (let e = 0; e < 12; e++) {
          const edge = EDGES[e]!;
          const va = corner[edge[0]]!;
          const vb = corner[edge[1]]!;
          if (va < 0 === vb < 0) continue;
          const t = va / (va - vb);
          const ca = CORNERS[edge[0]]!;
          const cb = CORNERS[edge[1]]!;
          const ex = ca[0] + (cb[0] - ca[0]) * t;
          const ey = ca[1] + (cb[1] - ca[1]) * t;
          const ez = ca[2] + (cb[2] - ca[2]) * t;
          cellGradient(corner, ex, ey, ez);
          const len = Math.hypot(grad[0]!, grad[1]!, grad[2]!) || 1;
          px[count] = ex;
          py[count] = ey;
          pz[count] = ez;
          nx[count] = grad[0]! / len;
          ny[count] = grad[1]! / len;
          nz[count] = grad[2]! / len;
          mx += ex;
          my += ey;
          mz += ez;
          count++;
        }
        let vx = mx / count;
        let vy = my / count;
        let vz = mz / count;
        for (let step = 0; step < RELAX_STEPS; step++) {
          let dx = 0;
          let dy = 0;
          let dz = 0;
          for (let i = 0; i < count; i++) {
            const d = nx[i]! * (vx - px[i]!) + ny[i]! * (vy - py[i]!) + nz[i]! * (vz - pz[i]!);
            dx += nx[i]! * d;
            dy += ny[i]! * d;
            dz += nz[i]! * d;
          }
          vx -= dx / count;
          vy -= dy / count;
          vz -= dz / count;
        }
        vx = Math.min(1, Math.max(0, vx));
        vy = Math.min(1, Math.max(0, vy));
        vz = Math.min(1, Math.max(0, vz));
        cellVertex[x + y * cx + z * cx * cy] = out.positions.length / 3;
        out.positions.push3(origin[0] + (x + vx) * cell, origin[1] + (y + vy) * cell, origin[2] + (z + vz) * cell);
      }
    }
  }

  const cellAt = (x: number, y: number, z: number) => cellVertex[x + y * cx + z * cx * cy]!;
  const quad = [0, 0, 0, 0];
  const pos = out.positions;
  for (let z = own.lo[2]; z < own.hi[2]; z++) {
    for (let y = own.lo[1]; y < own.hi[1]; y++) {
      for (let x = own.lo[0]; x < own.hi[0]; x++) {
        const v0 = at(x, y, z);
        for (let axis = 0; axis < 3; axis++) {
          const ex = x + (axis === 0 ? 1 : 0);
          const ey = y + (axis === 1 ? 1 : 0);
          const ez = z + (axis === 2 ? 1 : 0);
          if (ex >= sx || ey >= sy || ez >= sz) continue;
          const v1 = at(ex, ey, ez);
          if (v0 < 0 === v1 < 0) continue;
          // The four cells around the edge, counter-clockwise seen from +axis, in the (u, v) plane
          // where (axis, u, v) is right-handed.
          for (let k = 0; k < 4; k++) {
            const du = k === 0 || k === 3 ? -1 : 0;
            const dv = k < 2 ? -1 : 0;
            const c: Int3 = [x, y, z];
            c[(axis + 1) % 3] += du;
            c[(axis + 2) % 3] += dv;
            quad[k] = c[0] >= 0 && c[1] >= 0 && c[2] >= 0 ? cellAt(c[0], c[1], c[2]) : -1;
          }
          if (quad[0]! < 0 || quad[1]! < 0 || quad[2]! < 0 || quad[3]! < 0) continue;
          if (v0 >= 0) {
            const t = quad[1]!;
            quad[1] = quad[3]!;
            quad[3] = t;
          }
          const d02 = dist2(pos.data, quad[0]!, quad[2]!);
          const d13 = dist2(pos.data, quad[1]!, quad[3]!);
          if (d02 <= d13) {
            out.indices.push3(quad[0]!, quad[1]!, quad[2]!);
            out.indices.push3(quad[0]!, quad[2]!, quad[3]!);
          } else {
            out.indices.push3(quad[1]!, quad[2]!, quad[3]!);
            out.indices.push3(quad[1]!, quad[3]!, quad[0]!);
          }
        }
      }
    }
  }
}

function dist2(p: Float32Array, a: number, b: number): number {
  const dx = p[a * 3]! - p[b * 3]!;
  const dy = p[a * 3 + 1]! - p[b * 3 + 1]!;
  const dz = p[a * 3 + 2]! - p[b * 3 + 2]!;
  return dx * dx + dy * dy + dz * dz;
}
