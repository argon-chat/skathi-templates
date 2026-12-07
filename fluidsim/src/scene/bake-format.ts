// The bake cache's file format: one baked product per file, stored the way the GPU takes it (raw texels or
// buffer contents) behind a small header, so a cached load is a read and a writeTexture or writeBuffer.

/** Bumped whenever the file format changes: older files are then deleted. */
export const BAKE_VERSION = 6;

/**
 * Bumped when a generator's code changes what it makes; part of each entry's hash, so only that kind
 * is baked again (the stale file is replaced, or swept once unused).
 */
export const GENERATOR = { land: 2, volume: 3, mesh: 3, seeds: 1, textures: 2, sky: 1 } as const;

const MAGIC = 0x4d495346; // "FSIM"
const HEADER_WORDS = 12;
export const HEADER_BYTES = HEADER_WORDS * 4;

export const PRODUCT = {
  /** A 3D r16float texture: width, height, depth, one mip. */
  volumeR16f: 1,
  /** A buffer of float4s: count. */
  float4s: 2,
  /** A 2D r32float texture: width, height. */
  heightsR32f: 3,
  /** A mesh: vertex count, index count, chunk count; vertices, then uint32 indices, then chunks. */
  mesh: 4,
  /** A 2D texture array of rgba8 texels with its mips: width, height, layers; mips in `mips`. */
  textureRgba8: 5,
  /** A 2D rgba16float texture: width, height. */
  imageRgba16f: 6,
} as const;
export type ProductFormat = (typeof PRODUCT)[keyof typeof PRODUCT];

export interface Product {
  format: ProductFormat;
  /** Texels on each axis for a volume; [count, 1, 1] for float4s. */
  size: [number, number, number];
  mips: number;
  bytes: Uint8Array;
}

/** FNV-1a over 32-bit words (the tail byte by byte): cheap enough to check every load. */
export function checksum(bytes: Uint8Array): number {
  let h = 0x811c9dc5;
  const words = Math.floor(bytes.byteLength / 4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < words; i++) h = Math.imul(h ^ view.getUint32(i * 4, true), 0x01000193);
  for (let i = words * 4; i < bytes.byteLength; i++) h = Math.imul(h ^ (bytes[i] ?? 0), 0x01000193);
  return h >>> 0;
}

function fnv(text: string, seed: number): string {
  let h = seed;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** JSON with object keys sorted, so the same parameters always hash the same. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** The file name of a product: version, scene and kind in clear, then a hash of everything that decides its bytes. */
export function entryName(scene: string, kind: string, inputs: unknown): string {
  const text = stable({ version: BAKE_VERSION, scene, kind, inputs });
  return `v${BAKE_VERSION}-${scene}-${kind}-${fnv(text, 0x811c9dc5)}${fnv(text, 0x050c5d1f)}.bin`;
}

/** Splits a name `entryName` made back into its parts; null for any other file. */
export function parseEntryName(name: string): { version: number; scene: string; kind: string } | null {
  const m = /^v(\d+)-([a-z0-9]+)-([a-z0-9]+)-[0-9a-f]{16}\.bin$/.exec(name);
  return m ? { version: Number(m[1]), scene: m[2] ?? "", kind: m[3] ?? "" } : null;
}

export function encodeProduct(p: Product): Uint8Array {
  const out = new Uint8Array(HEADER_BYTES + p.bytes.byteLength);
  const view = new DataView(out.buffer);
  const words = [MAGIC, BAKE_VERSION, p.format, ...p.size, p.mips, p.bytes.byteLength, checksum(p.bytes), 0, 0, 0];
  words.forEach((w, i) => view.setUint32(i * 4, w >>> 0, true));
  out.set(p.bytes, HEADER_BYTES);
  return out;
}

/** The product in `file`, or null when the header, the length or the checksum is wrong: the caller rebakes. */
export function decodeProduct(
  file: Uint8Array,
  expect: { format: ProductFormat; size?: [number, number, number] },
): Product | null {
  if (file.byteLength < HEADER_BYTES) return null;
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const word = (i: number) => view.getUint32(i * 4, true);
  if (word(0) !== MAGIC || word(1) !== BAKE_VERSION || word(2) !== expect.format) return null;
  const size: [number, number, number] = [word(3), word(4), word(5)];
  if (expect.size && size.some((s, i) => s !== expect.size?.[i])) return null;
  const length = word(7);
  if (file.byteLength !== HEADER_BYTES + length) return null;
  const bytes = file.subarray(HEADER_BYTES);
  if (checksum(bytes) !== word(8)) return null;
  return { format: expect.format, size, mips: word(6), bytes };
}
