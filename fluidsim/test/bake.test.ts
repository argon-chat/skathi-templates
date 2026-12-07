import { expect, test } from "bun:test";
import {
  decodeProduct,
  encodeProduct,
  entryName,
  HEADER_BYTES,
  parseEntryName,
  PRODUCT,
} from "../src/scene/bake-format";
import { fillParticles, fromHalf, sampleVolume, toHalf, type BakeRequest } from "../src/scene/bake-protocol";
import type { Vec3 } from "../src/gfx/math";

function volume(): { bytes: Uint8Array; size: [number, number, number] } {
  const size: [number, number, number] = [5, 4, 3];
  const halves = new Uint16Array(size[0] * size[1] * size[2]).map((_, i) => toHalf(i * 0.25 - 3));
  return { bytes: new Uint8Array(halves.buffer), size };
}

test("a cached product decodes to the bytes that were baked", () => {
  const { bytes, size } = volume();
  const file = encodeProduct({ format: PRODUCT.volumeR16f, size, mips: 1, bytes });
  const back = decodeProduct(file, { format: PRODUCT.volumeR16f, size });
  expect(back?.size).toEqual(size);
  expect(Array.from(back?.bytes ?? [])).toEqual(Array.from(bytes));
});

test("damaged, truncated or mismatched cache files are rejected", () => {
  const { bytes, size } = volume();
  const file = encodeProduct({ format: PRODUCT.volumeR16f, size, mips: 1, bytes });
  const flipped = file.slice();
  flipped[HEADER_BYTES + 7]! ^= 0x10;
  expect(decodeProduct(flipped, { format: PRODUCT.volumeR16f, size })).toBeNull();
  expect(decodeProduct(file.subarray(0, file.byteLength - 2), { format: PRODUCT.volumeR16f, size })).toBeNull();
  expect(decodeProduct(file, { format: PRODUCT.float4s })).toBeNull();
  expect(decodeProduct(file, { format: PRODUCT.volumeR16f, size: [5, 4, 4] })).toBeNull();
  const otherVersion = file.slice();
  new DataView(otherVersion.buffer).setUint32(4, 999, true);
  expect(decodeProduct(otherVersion, { format: PRODUCT.volumeR16f, size })).toBeNull();
});

test("entry names depend on the bake inputs, not on key order", () => {
  const a = entryName("water", "sdf", { size: [128, 64, 112], shape: { seed: 3, rim: 1.25 } });
  const b = entryName("water", "sdf", { shape: { rim: 1.25, seed: 3 }, size: [128, 64, 112] });
  const c = entryName("water", "sdf", { size: [128, 64, 112], shape: { seed: 3, rim: 1.3 } });
  expect(a).toBe(b);
  expect(a).not.toBe(c);
  expect(parseEntryName(a)).toMatchObject({ scene: "water", kind: "sdf" });
  expect(parseEntryName("index.json")).toBeNull();
  expect(parseEntryName("v1-water-sdf-0123.bin")).toBeNull();
});

test("half floats round-trip within half precision, including subnormals and overflow", () => {
  for (const v of [0, 1, -1, 0.5, 3.14159, -2.71828, 1000, 65504, 1e-3, -6e-5, 3e-7]) {
    const back = fromHalf(toHalf(v));
    expect(Math.abs(back - v)).toBeLessThanOrEqual(Math.max(Math.abs(v) * 2 ** -11, 2 ** -25));
  }
  expect(fromHalf(toHalf(1e6))).toBe(Infinity);
  expect(fromHalf(toHalf(-1e6))).toBe(-Infinity);
  expect(toHalf(1 + 2 ** -11)).toBe(toHalf(1));
  expect(toHalf(1 + 3 * 2 ** -11)).toBe(toHalf(1 + 2 ** -9));
});

test("seeded particles stay clear of the solid and inside the margin", () => {
  const size: Vec3 = [16, 16, 16];
  const min: Vec3 = [0, 0, 0];
  const max: Vec3 = [4, 4, 4];
  const distances = new Float32Array(16 ** 3);
  for (let z = 0; z < 16; z++)
    for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) distances[(z * 16 + y) * 16 + x] = (y + 0.5) * 0.25 - 1.5;
  const fill: BakeRequest["fill"] = {
    boxes: [{ min: [0, 0, 0], max: [4, 3, 4] }],
    cell: 0.1,
    density: 4,
    capacity: 100000,
    margin: 2,
    domainMin: [0, 0, 0],
    grid: [41, 41, 41],
    temperature: 0.5,
  };
  const { seeds, count } = fillParticles(distances, size, min, max, fill);
  expect(count).toBeGreaterThan(1000);
  for (let i = 0; i < count; i++) {
    const p: Vec3 = [seeds[i * 4]!, seeds[i * 4 + 1]!, seeds[i * 4 + 2]!];
    expect(p.every((v, k) => v >= fill.margin && v <= fill.grid[k]! - 1 - fill.margin)).toBe(true);
    const world = p.map((v) => v * fill.cell) as Vec3;
    expect(sampleVolume(distances, size, min, max, world)).toBeGreaterThanOrEqual(fill.cell * 0.6 - 1e-4);
    expect(seeds[i * 4 + 3]).toBe(0.5);
  }
  expect(fillParticles(distances, size, min, max, { ...fill, capacity: 50 }).count).toBe(50);
});
