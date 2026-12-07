// Mip chains of square rgba8 textures, made on the CPU: colour averaged in linear light, and normal maps
// renormalized per level, the spread of the normals averaged away moved into the roughness (Toksvig), so
// a distant surface reads as rough instead of flat and shiny.

export function mipLevels(size: number): number {
  return Math.floor(Math.log2(size)) + 1;
}

/** Texels in a chain of `levels` mips from `size`. */
export function chainTexels(size: number, levels: number): number {
  let total = 0;
  for (let l = 0, s = size; l < levels; l++, s = Math.max(1, s >> 1)) total += s * s;
  return total;
}

const toLinear = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  toLinear[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}
const toSrgb = (c: number) => {
  const v = c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(v * 255)));
};
const byte = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255)));

/**
 * Writes the mips of `out[0 .. size²)` after it into `out`. `kind` says how to average: "colour" texels
 * hold sRGB rgb and a linear alpha; "normal" texels hold a normal's xy, a roughness and a linear value.
 */
export function buildMips(out: Uint32Array, size: number, levels: number, kind: "colour" | "normal") {
  let src = 0;
  let s = size;
  for (let l = 1; l < levels; l++) {
    const d = Math.max(1, s >> 1);
    const dst = src + s * s;
    for (let y = 0; y < d; y++) {
      for (let x = 0; x < d; x++) {
        const a = out[src + 2 * y * s + 2 * x]!;
        const b = out[src + 2 * y * s + Math.min(2 * x + 1, s - 1)]!;
        const c = out[src + Math.min(2 * y + 1, s - 1) * s + 2 * x]!;
        const e = out[src + Math.min(2 * y + 1, s - 1) * s + Math.min(2 * x + 1, s - 1)]!;
        out[dst + y * d + x] = kind === "colour" ? averageColour(a, b, c, e) : averageNormal(a, b, c, e);
      }
    }
    src = dst;
    s = d;
  }
}

function averageColour(...t: number[]): number {
  let r = 0;
  let g = 0;
  let b = 0;
  let a = 0;
  for (const v of t) {
    r += toLinear[v & 255]!;
    g += toLinear[(v >>> 8) & 255]!;
    b += toLinear[(v >>> 16) & 255]!;
    a += v >>> 24;
  }
  return (toSrgb(r / 4) | (toSrgb(g / 4) << 8) | (toSrgb(b / 4) << 16) | (Math.round(a / 4) << 24)) >>> 0;
}

function averageNormal(...t: number[]): number {
  let x = 0;
  let y = 0;
  let z = 0;
  let rough2 = 0;
  let w = 0;
  for (const v of t) {
    const nx = (v & 255) / 127.5 - 1;
    const ny = ((v >>> 8) & 255) / 127.5 - 1;
    x += nx;
    y += ny;
    z += Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));
    const r = ((v >>> 16) & 255) / 255;
    rough2 += r * r;
    w += v >>> 24;
  }
  const len = Math.hypot(x, y, z) / 4 || 1;
  const spread = Math.min(1, (1 - len) / len);
  const roughness = Math.sqrt(Math.min(1, rough2 / 4 + spread));
  const k = 1 / (len * 4);
  return (byte(x * k * 0.5 + 0.5) | (byte(y * k * 0.5 + 0.5) << 8) | (byte(roughness) << 16) | (Math.round(w / 4) << 24)) >>> 0;
}
