// A static mesh in the form the GPU draws it: interleaved 24-byte vertices (position, two octahedral
// normals as snorm16, four unorm8 attributes), uint32 indices, and chunks with their bounds for culling.

import type { Vec3 } from "../math";

export const VERTEX_BYTES = 24;
const CHUNK_FLOATS = 8;

export interface MeshChunk {
  /** First index and index count. */
  first: number;
  count: number;
  min: Vec3;
  max: Vec3;
}

export interface PackedMesh {
  vertices: Uint8Array;
  indices: Uint32Array;
  chunks: MeshChunk[];
}

export function vertexCount(m: PackedMesh): number {
  return m.vertices.byteLength / VERTEX_BYTES;
}

/** Vertices from positions (xyz) and three packed attribute words per vertex. */
export function interleave(positions: Float32Array, words: Uint32Array, wordStride: number): Uint8Array {
  const n = positions.length / 3;
  const out = new ArrayBuffer(n * VERTEX_BYTES);
  const f = new Float32Array(out);
  const u = new Uint32Array(out);
  for (let i = 0; i < n; i++) {
    f[i * 6] = positions[i * 3]!;
    f[i * 6 + 1] = positions[i * 3 + 1]!;
    f[i * 6 + 2] = positions[i * 3 + 2]!;
    u[i * 6 + 3] = words[i * wordStride]!;
    u[i * 6 + 4] = words[i * wordStride + 1]!;
    u[i * 6 + 5] = words[i * wordStride + 2]!;
  }
  return new Uint8Array(out);
}

/** The mesh as one run of bytes, and the three counts that say how to split it again. */
export function encodeMesh(m: PackedMesh): { size: [number, number, number]; bytes: Uint8Array } {
  const chunkBytes = m.chunks.length * CHUNK_FLOATS * 4;
  const bytes = new Uint8Array(m.vertices.byteLength + m.indices.byteLength + chunkBytes);
  bytes.set(m.vertices, 0);
  bytes.set(new Uint8Array(m.indices.buffer, m.indices.byteOffset, m.indices.byteLength), m.vertices.byteLength);
  const chunks = new Float32Array(m.chunks.length * CHUNK_FLOATS);
  m.chunks.forEach((c, i) => chunks.set([c.first, c.count, ...c.min, ...c.max], i * CHUNK_FLOATS));
  bytes.set(new Uint8Array(chunks.buffer), m.vertices.byteLength + m.indices.byteLength);
  return { size: [vertexCount(m), m.indices.length, m.chunks.length], bytes };
}

export function decodeMesh(size: [number, number, number], bytes: Uint8Array): PackedMesh {
  const [vertices, indices, chunks] = size;
  const copy = bytes.slice();
  const vBytes = vertices * VERTEX_BYTES;
  const c = new Float32Array(copy.buffer, vBytes + indices * 4, chunks * CHUNK_FLOATS);
  return {
    vertices: new Uint8Array(copy.buffer, 0, vBytes),
    indices: new Uint32Array(copy.buffer, vBytes, indices),
    chunks: Array.from({ length: chunks }, (_, i) => ({
      first: c[i * CHUNK_FLOATS]!,
      count: c[i * CHUNK_FLOATS + 1]!,
      min: [c[i * CHUNK_FLOATS + 2]!, c[i * CHUNK_FLOATS + 3]!, c[i * CHUNK_FLOATS + 4]!],
      max: [c[i * CHUNK_FLOATS + 5]!, c[i * CHUNK_FLOATS + 6]!, c[i * CHUNK_FLOATS + 7]!],
    })),
  };
}

/** Bounds of the vertices `indices[first .. first + count)` refer to. */
export function boundsOf(positions: Float32Array, indices: Uint32Array, first: number, count: number): [Vec3, Vec3] {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let k = first; k < first + count; k++) {
    const v = indices[k]! * 3;
    for (let a = 0; a < 3; a++) {
      const p = positions[v + a]!;
      if (p < min[a]!) min[a] = p;
      if (p > max[a]!) max[a] = p;
    }
  }
  return [min, max];
}
