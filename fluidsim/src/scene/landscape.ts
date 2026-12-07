// Each scene's land: a height field drawn from the simulated basin outward (a cove in a rocky coast, a
// hollow under rock walls, the flank of a volcano), then eroded, and the rocks that stand on it, placed
// by hand for the ones the fluid meets and scattered by zone for the rest. Runs in the scene worker; the
// results feed `field.slang`.

import { hydraulicErosion, heightAt, thermalErosion, type Heightfield } from "../gfx/mesh/heightfield";
import { fbm, random, ridged, warp } from "../gfx/noise";
import type { Vec3 } from "../gfx/math";
import { ROCK_KIND, type Basin, type Rock, type RockKind, type Terrain } from "./spec";

export const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** Floats per rock in the buffer `field.slang` reads (`RockInstance`). */
export const ROCK_FLOATS = 16;

function roundedBox(px: number, pz: number, hx: number, hz: number, r: number): number {
  const qx = Math.abs(px) - hx + r;
  const qz = Math.abs(pz) - hz + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qz), 0) - r;
}

/** Signed distance from the basin's rim (negative inside), metres. */
export function basinDistance(b: Basin, x: number, z: number): number {
  return roundedBox(x - b.centre[0], z - b.centre[1], b.half[0], b.half[1], b.corner);
}

/** The simulated basin's ground: a floor, a rim, a shelf rising toward +x, a mouth to -x. */
function basinHeight(b: Basin, seed: number, x: number, z: number): number {
  const relx = x - b.centre[0];
  const relz = z - b.centre[1];
  const rim = smoothstep(-b.rimSoftness, b.rimSoftness * 0.6, basinDistance(b, x, z));
  const mouth = b.mouth * smoothstep(0.1, -0.7, relx / b.half[0]) * smoothstep(0.85, 0.45, Math.abs(relz) / b.half[1]);
  let h = lerp(b.floor, lerp(b.rim, b.floor - 0.4, mouth), rim);
  h += Math.max(x - b.shelfStart, 0) * b.shelfSlope * (1 - rim);
  h += fbm(x * b.noiseScale + seed * 17, z * b.noiseScale + seed * 17, seed, 4) * b.noise * (0.35 + 0.65 * rim);
  return h;
}

/** How much of the basin's own ground holds at `x`, `z`: 1 inside it, 0 out in the land around. */
export function basinWeight(b: Basin, x: number, z: number): number {
  const rx = (x - b.centre[0]) / b.half[0];
  const rz = (z - b.centre[1]) / b.half[1];
  return 1 - smoothstep(1.05, 1.6, Math.hypot(rx, rz));
}

/** Where the coast runs: the x of the shore at `z`, with the cove cut into it around z = 0. */
function shoreX(t: Terrain, z: number): number {
  const s = t.seed;
  const reach = Math.exp(-0.5 * (z / 2.7) ** 2);
  return -7 + 10.5 * reach + 6 * fbm(z * 0.03, 3.1, s + 3, 3) * smoothstep(4, 24, Math.abs(z));
}

/** Signed distance inland from the shore (water scene), metres. */
export function inland(t: Terrain, x: number, z: number): number {
  return x - shoreX(t, z);
}

function coast(t: Terrain, x: number, z: number): number {
  const sea = t.seaLevel;
  const s = t.seed;
  const [wx, wz] = warp(x * 0.02, z * 0.02, s, 0.7);
  const d = inland(t, x, z);
  // A distant headland across the bay, for the horizon.
  const hx = x + 190;
  const hz = z - 150;
  const head = Math.exp(-((hx * hx) / (2 * 55 * 55) + (hz * hz) / (2 * 90 * 90)));
  const headland = head * (34 * (0.55 + 0.45 * ridged(x * 0.012, z * 0.012, s + 41, 5)));
  if (d >= 0) {
    const cliff = 2.6 * (1 - Math.exp(-d / 1.6));
    const hills = t.relief * (0.3 + 0.7 * ridged(wx * 0.5, wz * 0.5, s + 11, 6)) * smoothstep(3, 70, d);
    const bumps = 0.7 * fbm(x * 0.09, z * 0.09, s + 5, 4) * smoothstep(0.5, 8, d);
    return Math.max(sea + cliff + hills + bumps, sea - 30 + headland);
  }
  const off = -d;
  const depth = 2.8 * (1 - Math.exp(-off / 6)) + 0.6 * (1 - Math.exp(-off / 0.9)) + 0.09 * off;
  const floor = sea - depth + 0.6 * fbm(x * 0.05, z * 0.05, s + 7, 3) * smoothstep(1, 10, off);
  return headland > 0.02 ? Math.max(floor, lerp(floor, sea - 8 + headland, smoothstep(0.02, 0.2, head))) : floor;
}

function hollow(t: Terrain, x: number, z: number): number {
  const b = t.basin;
  const rx = (x - b.centre[0]) / (b.half[0] + 2.4);
  const rz = (z - b.centre[1]) / (b.half[1] + 2.4);
  const [wx, wz] = warp(x * 0.05, z * 0.05, t.seed, 0.5);
  const r = Math.hypot(rx, rz) + 0.12 * fbm(wx * 2, wz * 2, t.seed + 3, 3);
  const wall = smoothstep(0.75, 1.35, r) * (4.5 + 2.5 * fbm(x * 0.2, z * 0.2, t.seed + 9, 3));
  const hills = t.relief * ridged(wx * 0.4, wz * 0.4, t.seed + 11, 5) * smoothstep(1.3, 6, r);
  return b.rim + wall + hills + 0.5 * fbm(x * 0.1, z * 0.1, t.seed + 5, 4);
}

function flank(t: Terrain, x: number, z: number): number {
  const b = t.basin;
  const [wx, wz] = warp(x * 0.02, z * 0.02, t.seed, 0.8);
  const slope = -0.22 * x;
  const sideways = Math.abs(z - b.centre[1]);
  const banks = smoothstep(b.half[1] * 0.8, b.half[1] * 3, sideways) * 2.2;
  const cones = t.relief * ridged(wx * 0.6, wz * 0.6, t.seed + 13, 5) * smoothstep(6, 40, Math.hypot(x, z));
  return b.rim + slope + banks + cones + 0.6 * fbm(x * 0.12, z * 0.12, t.seed + 5, 4);
}

/** The land before erosion at world `x`, `z`. */
export function landHeight(t: Terrain, x: number, z: number): number {
  const outer = t.land === "coast" ? coast(t, x, z) : t.land === "hollow" ? hollow(t, x, z) : flank(t, x, z);
  const w = basinWeight(t.basin, x, z);
  if (w <= 0) return outer;
  return lerp(outer, basinHeight(t.basin, t.seed, x, z), w);
}

/** The scene's height field, `size` samples a side over `extent` metres around the origin, eroded. */
export function buildHeightfield(t: Terrain, size: number, extent: number, progress?: (f: number) => void): Heightfield {
  const data = new Float32Array(size * size);
  const spacing = extent / (size - 1);
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      data[j * size + i] = landHeight(t, (i - (size - 1) / 2) * spacing, (j - (size - 1) / 2) * spacing);
    }
    if (j % 128 === 0) progress?.((j / size) * 0.3);
  }
  const hf: Heightfield = { size, extent, centre: [0, 0], data };
  const before = data.slice();
  const keepBasin = (x: number, z: number) => 1 - basinWeight(t.basin, x, z);
  const land = t.seaLevel > -1000 ? t.seaLevel : -1e9;
  thermalErosion(hf, {
    iterations: 24,
    talus: t.land === "flank" ? 0.75 : 1.1,
    rate: 0.25,
    mask: (x, z) => keepBasin(x, z) * (heightAt(hf, x, z) > land - 1 ? 1 : 0.3),
  });
  progress?.(0.5);
  hydraulicErosion(hf, {
    droplets: Math.round(size * size * 0.28),
    seed: t.seed * 31 + 7,
    lifetime: 40,
    inertia: 0.08,
    capacity: 5,
    minCapacity: 0.002,
    deposition: 0.25,
    erosion: 0.3,
    evaporation: 0.015,
    gravity: 6,
    radius: 2,
    start: (x, z) => keepBasin(x, z) * (heightAt(hf, x, z) > land + 0.6 ? 1 : 0),
    floor: land - 0.6,
  });
  // Droplets run downhill into the basin and leave their sediment there; the basin keeps its own shape.
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const w = basinWeight(t.basin, (i - (size - 1) / 2) * spacing, (j - (size - 1) / 2) * spacing);
      if (w > 0) data[j * size + i] = lerp(data[j * size + i]!, before[j * size + i]!, w);
    }
  }
  progress?.(1);
  return hf;
}

interface Placed {
  centre: Vec3;
  radius: number;
}

function quaternion(yaw: number, tilt: number, tiltDir: number): [number, number, number, number] {
  const ax = Math.cos(tiltDir);
  const az = Math.sin(tiltDir);
  const st = Math.sin(tilt / 2);
  const q1: [number, number, number, number] = [ax * st, 0, az * st, Math.cos(tilt / 2)];
  const sy = Math.sin(yaw / 2);
  const q2: [number, number, number, number] = [0, sy, 0, Math.cos(yaw / 2)];
  return [
    q1[3] * q2[0] + q1[0] * q2[3] + q1[1] * q2[2] - q1[2] * q2[1],
    q1[3] * q2[1] - q1[0] * q2[2] + q1[1] * q2[3] + q1[2] * q2[0],
    q1[3] * q2[2] + q1[0] * q2[1] - q1[1] * q2[0] + q1[2] * q2[3],
    q1[3] * q2[3] - q1[0] * q2[0] - q1[1] * q2[1] - q1[2] * q2[2],
  ];
}

function pushRock(out: number[], r: Rock, seed: number, rnd: () => number) {
  const radii: Vec3 = [r.radius * r.scale[0], r.radius * r.scale[1], r.radius * r.scale[2]];
  const big = Math.max(...radii);
  const small = Math.min(...radii);
  const q = quaternion(r.turn ?? rnd() * Math.PI * 2, r.tilt ?? rnd() * 0.25, rnd() * Math.PI * 2);
  const seedBits = new Float32Array(new Uint32Array([(seed * 2654435761) >>> 0]).buffer)[0]!;
  out.push(
    ...r.centre,
    big * 1.12 + r.roughness * small * 1.5 + 0.06,
    ...radii,
    seedBits,
    ...q,
    ROCK_KIND[r.kind ?? "boulder"],
    r.roughness,
    r.cracks ?? 0.3,
    r.bed ?? 0,
  );
}

/**
 * The rocks of a scene, as `RockInstance`s: the hand-placed ones of the spec, then each scatter's, each
 * on the ground and partly buried, kept apart from the rocks already placed and out of the open water.
 */
export function placeRocks(t: Terrain, hf: Heightfield): { data: Float32Array; count: number } {
  const out: number[] = [];
  const placed: Placed[] = [];
  const rnd = random(t.seed * 977 + 3);
  let seed = t.seed * 1000;
  for (const r of t.rocks) {
    pushRock(out, r, seed++, rnd);
    placed.push({ centre: r.centre, radius: r.radius * Math.max(...r.scale) });
  }
  const [x0, , z0] = t.near.min;
  const [x1, , z1] = t.near.max;
  for (const s of t.scatter) {
    let made = 0;
    for (let tries = 0; tries < s.count * 60 && made < s.count; tries++) {
      const x = s.at ? s.at[0] + (rnd() * 2 - 1) * (s.spread ?? 3) : lerp(x0 + 0.5, x1 - 0.5, rnd());
      const z = s.at ? s.at[1] + (rnd() * 2 - 1) * (s.spread ?? 3) : lerp(z0 + 0.5, z1 - 0.5, rnd());
      if (!inZone(t, s.zone, x, z, hf)) continue;
      const size = lerp(s.size[0], s.size[1], Math.pow(rnd(), 1.6));
      const scale: Vec3 = [0.8 + rnd() * 0.45, (s.flatten ?? 0.75) * (0.8 + rnd() * 0.4), 0.8 + rnd() * 0.45];
      const radius = size * Math.max(...scale);
      if (placed.some((p) => Math.hypot(p.centre[0] - x, p.centre[2] - z) < (p.radius + radius) * (s.overlap ?? 0.75))) continue;
      if (t.basin && s.zone !== "rim" && basinDistance(t.basin, x, z) < radius * 0.5) continue;
      const ground = heightAt(hf, x, z);
      const y = ground + size * scale[1] * lerp(-0.35, 0.25, rnd());
      const rock: Rock = {
        centre: [x, y, z],
        radius: size,
        scale,
        roughness: s.roughness,
        kind: s.kind,
        cracks: s.cracks,
        bed: s.bed ? s.bed * (0.8 + rnd() * 0.4) : 0,
      };
      pushRock(out, rock, seed++, rnd);
      placed.push({ centre: rock.centre, radius });
      made++;
    }
  }
  return { data: new Float32Array(out), count: out.length / ROCK_FLOATS };
}

function inZone(t: Terrain, zone: RockKindZone, x: number, z: number, hf: Heightfield): boolean {
  const b = t.basin;
  const db = basinDistance(b, x, z);
  const h = heightAt(hf, x, z);
  switch (zone) {
    case "rim":
      return db > -0.35 && db < 1.4;
    case "shore": {
      if (t.land !== "coast") return db > 1.2 && db < 5;
      const d = inland(t, x, z);
      return d > -3 && d < 2.5 && db > 0.9;
    }
    case "beach":
      return db < -0.2 && h > t.seaLevel + 0.15 && h < t.seaLevel + 0.7;
    case "land":
      return db > 2.5 && (t.land !== "coast" || inland(t, x, z) > 2.5);
    case "anywhere":
      return true;
  }
}

export type RockKindZone = "rim" | "shore" | "beach" | "land" | "anywhere";
export type { RockKind };
