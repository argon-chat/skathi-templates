// Gradient noise on the CPU, for generators that run in a worker: 2D Perlin with seeds, fractal sums,
// ridged noise and domain warping. Deterministic across machines: integer hashing only.

/** A 32-bit integer hash of two lattice coordinates and a seed. */
export function hash2i(x: number, y: number, seed: number): number {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(seed | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/** A uniform number in [0, 1) for a lattice point. */
export function hash01(x: number, y: number, seed: number): number {
  return hash2i(x, y, seed) / 4294967296;
}

const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);

function grad(ix: number, iy: number, seed: number, dx: number, dy: number): number {
  const h = hash2i(ix, iy, seed);
  const a = (h / 4294967296) * Math.PI * 2;
  return Math.cos(a) * dx + Math.sin(a) * dy;
}

/** 2D Perlin noise in about [-1, 1]. */
export function perlin(x: number, y: number, seed = 0): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const u = fade(fx);
  const v = fade(fy);
  const a = grad(ix, iy, seed, fx, fy);
  const b = grad(ix + 1, iy, seed, fx - 1, fy);
  const c = grad(ix, iy + 1, seed, fx, fy - 1);
  const d = grad(ix + 1, iy + 1, seed, fx - 1, fy - 1);
  return (a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v) * 1.41421356;
}

/** A fractal sum of `octaves` of Perlin noise, normalised to about [-1, 1]. */
export function fbm(x: number, y: number, seed: number, octaves = 5, lacunarity = 2, gain = 0.5): number {
  let sum = 0;
  let amp = 1;
  let norm = 0;
  let f = 1;
  for (let i = 0; i < octaves; i++) {
    sum += perlin(x * f, y * f, seed + i * 131) * amp;
    norm += amp;
    amp *= gain;
    f *= lacunarity;
  }
  return sum / norm;
}

/** Ridged multifractal in [0, 1]: sharp crests where the noise crosses zero, each octave weighted by the last. */
export function ridged(x: number, y: number, seed: number, octaves = 5, lacunarity = 2.1, gain = 0.5): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let f = 1;
  let weight = 1;
  for (let i = 0; i < octaves; i++) {
    let n = 1 - Math.abs(perlin(x * f, y * f, seed + i * 97));
    n *= n * weight;
    weight = Math.min(1, Math.max(0, n * 2));
    sum += n * amp;
    norm += amp;
    amp *= gain;
    f *= lacunarity;
  }
  return sum / norm;
}

/** `p` moved by two fractal noises of `strength` (Quilez's domain warping). */
export function warp(x: number, y: number, seed: number, strength: number, octaves = 4): [number, number] {
  return [
    x + fbm(x, y, seed + 17, octaves) * strength,
    y + fbm(x + 5.2, y + 1.3, seed + 29, octaves) * strength,
  ];
}

/** A seeded uniform generator (xorshift32). */
export function random(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}
