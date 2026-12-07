// Scenery props: palms, shrubs, ferns, grass, pebbles, seaweed, driftwood, mushrooms, roots, stalagmites and
// basalt columns, built as triangle meshes here once and drawn instanced into the G-buffer by `PropsPass`.
// Every kind lives in one vertex buffer; a scene lists clusters of them and `scatterProps` turns those into
// instances.

import type { Rgb } from "../gfx/volume";

export const PROP_KINDS = [
  "palm",
  "shrub",
  "fern",
  "grass",
  "pebble",
  "seaweed",
  "driftwood",
  "mushroom",
  "root",
  "stalagmite",
  "column",
] as const;
export type PropKind = (typeof PROP_KINDS)[number];

/** How a fragment of a prop is shaded; the `part` of its vertices. */
export const PART = { trunk: 0, frond: 1, leaf: 2, wood: 3, stone: 4, cap: 5, stem: 6, nut: 7 } as const;

/** Floats per vertex: position + flex, normal + part, uv + shape. */
export const VERTEX_FLOATS = 12;
/** Floats per instance: place, tint + lean, shape. */
export const INSTANCE_FLOATS = 12;

export interface PropCluster {
  kind: PropKind;
  /** Centre of the cluster on the ground (x, z), metres. */
  at: [number, number];
  /** Radius the cluster spreads over (m). */
  spread: number;
  count: number;
  /** Uniform size range. */
  scale: [number, number];
  tint: Rgb;
  /** Most a prop leans from upright (radians). */
  lean?: number;
  /** Height stretch range, for columns and stalagmites. */
  stretch?: [number, number];
  /** How far it sinks into the ground (m). */
  sink?: number;
}

export interface PropMesh {
  vertices: Float32Array;
  /** First vertex and vertex count of each kind. */
  ranges: Record<PropKind, { first: number; count: number }>;
}

type V3 = [number, number, number];

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const normalize = (a: V3): V3 => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

/** A seeded generator, so every launch builds the same props. */
export function random(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

class Builder {
  readonly data: number[] = [];

  get count() {
    return this.data.length / VERTEX_FLOATS;
  }

  /** A random number per leaf, written with every vertex of the strip being built. */
  leaf = 0;

  vertex(p: V3, n: V3, flex: number, part: number, u: number, v: number, shape = 0) {
    this.data.push(p[0], p[1], p[2], flex, n[0], n[1], n[2], part, u, v, shape, this.leaf);
  }

  /** A tube along `path` with a radius per point; `flexOf` gives each ring's sway weight. */
  tube(path: V3[], radii: number[], sides: number, part: number, flexOf: (i: number) => number, wobble = 0, seed = 1) {
    const rings: { p: V3; n: V3 }[][] = [];
    const rnd = random(seed);
    const bumps = Array.from({ length: sides }, () => 1 + (rnd() - 0.5) * wobble);
    let side: V3 = [1, 0, 0];
    for (let i = 0; i < path.length; i++) {
      const a = path[Math.max(0, i - 1)]!;
      const b = path[Math.min(path.length - 1, i + 1)]!;
      const t = normalize(sub(b, a));
      side = normalize(cross(cross(t, side), t));
      if (!Number.isFinite(side[0]) || Math.abs(side[0]) + Math.abs(side[1]) + Math.abs(side[2]) < 1e-3)
        side = [0, 0, 1];
      const up = cross(t, side);
      const ring: { p: V3; n: V3 }[] = [];
      for (let k = 0; k <= sides; k++) {
        const ang = (k / sides) * Math.PI * 2;
        const n = normalize(add(scale(side, Math.cos(ang)), scale(up, Math.sin(ang))));
        const r = radii[i]! * bumps[k % sides]!;
        ring.push({ p: add(path[i]!, scale(n, r)), n });
      }
      rings.push(ring);
    }
    for (let i = 0; i + 1 < rings.length; i++) {
      const u0 = i / (rings.length - 1);
      const u1 = (i + 1) / (rings.length - 1);
      for (let k = 0; k < sides; k++) {
        const a = rings[i]![k]!;
        const b = rings[i]![k + 1]!;
        const c = rings[i + 1]![k]!;
        const d = rings[i + 1]![k + 1]!;
        const v0 = k / sides;
        const v1 = (k + 1) / sides;
        this.vertex(a.p, a.n, flexOf(i), part, u0, v0);
        this.vertex(c.p, c.n, flexOf(i + 1), part, u1, v0);
        this.vertex(b.p, b.n, flexOf(i), part, u0, v1);
        this.vertex(b.p, b.n, flexOf(i), part, u0, v1);
        this.vertex(c.p, c.n, flexOf(i + 1), part, u1, v0);
        this.vertex(d.p, d.n, flexOf(i + 1), part, u1, v1);
      }
    }
    return rings;
  }

  /** A flat cap over the last ring of a tube. */
  cap(ring: { p: V3; n: V3 }[], centre: V3, n: V3, part: number, flex: number) {
    for (let k = 0; k + 1 < ring.length; k++) {
      this.vertex(centre, n, flex, part, 1, 0.5);
      this.vertex(ring[k]!.p, n, flex, part, 1, 0);
      this.vertex(ring[k + 1]!.p, n, flex, part, 1, 1);
    }
  }

  /**
   * A leaf or frond: a strip along `spine`, folded along its midrib (a shallow V), `width(t)` wide on
   * each side. uv.x runs along it, uv.y across (-1 to 1).
   */
  strip(spine: V3[], width: (t: number) => number, part: number, flex: (t: number) => number, fold: number, shape = 0) {
    const cols: { p: V3; n: V3; t: number }[][] = [];
    for (let i = 0; i < spine.length; i++) {
      const t = i / (spine.length - 1);
      const a = spine[Math.max(0, i - 1)]!;
      const b = spine[Math.min(spine.length - 1, i + 1)]!;
      const along = normalize(sub(b, a));
      let across = normalize(cross(along, [0, 1, 0]));
      if (!Number.isFinite(across[0])) across = [1, 0, 0];
      const up = normalize(cross(across, along));
      const w = width(t);
      const lift = scale(up, w * fold);
      const left = add(add(spine[i]!, scale(across, -w)), lift);
      const right = add(add(spine[i]!, scale(across, w)), lift);
      const nl = normalize(add(up, scale(across, fold)));
      const nr = normalize(add(up, scale(across, -fold)));
      cols.push([
        { p: left, n: nl, t },
        { p: spine[i]!, n: up, t },
        { p: right, n: nr, t },
      ]);
    }
    for (let i = 0; i + 1 < cols.length; i++) {
      for (let j = 0; j < 2; j++) {
        const a = cols[i]![j]!;
        const b = cols[i]![j + 1]!;
        const c = cols[i + 1]![j]!;
        const d = cols[i + 1]![j + 1]!;
        const va = j - 1;
        const vb = j;
        this.vertex(a.p, a.n, flex(a.t), part, a.t, va, shape);
        this.vertex(c.p, c.n, flex(c.t), part, c.t, va, shape);
        this.vertex(b.p, b.n, flex(b.t), part, b.t, vb, shape);
        this.vertex(b.p, b.n, flex(b.t), part, b.t, vb, shape);
        this.vertex(c.p, c.n, flex(c.t), part, c.t, va, shape);
        this.vertex(d.p, d.n, flex(d.t), part, d.t, vb, shape);
      }
    }
  }
}

/** A spine that leaves `from` along `dir` and bends down under its own weight. */
function arc(from: V3, dir: V3, length: number, droop: number, segments: number): V3[] {
  const out: V3[] = [from];
  let d = normalize(dir);
  let p = from;
  const step = length / segments;
  for (let i = 0; i < segments; i++) {
    p = add(p, scale(d, step));
    out.push(p);
    d = normalize(add(d, [0, -droop / segments, 0]));
  }
  return out;
}

/** The point and direction a fraction `t` of the way along a polyline. */
function pointAlong(path: V3[], t: number): { p: V3; d: V3 } {
  const f = Math.min(1, Math.max(0, t)) * (path.length - 1);
  const i = Math.min(path.length - 2, Math.floor(f));
  const a = path[i]!;
  const b = path[i + 1]!;
  return { p: add(a, scale(sub(b, a), f - i)), d: normalize(sub(b, a)) };
}

interface Pinnate {
  /** Leaflets on each side. */
  pairs: number;
  /** Longest leaflet (m), halfway along. */
  length: number;
  /** Leaflet half-width (m). */
  width: number;
  droop: number;
  /** How far leaflets rise from the rachis's plane, so the frond is a shallow V. */
  lift: number;
  /** Leaf shape passed to the shader: 0 green, 2 dead and dry. */
  shape: number;
  /** Sway weight at the frond's base. */
  flex: number;
  /** Share of leaflets torn off. */
  gaps: number;
}

/** A pinnate frond: a thin rachis along `spine`, a folded leaflet either side of it every step, angled toward the tip. */
function pinnate(b: Builder, rnd: () => number, spine: V3[], o: Pinnate) {
  b.leaf = 0.5;
  b.strip(
    spine,
    (t) => o.width * 0.5 * (1 - t * 0.7),
    PART.frond,
    (t) => o.flex + t,
    0.6,
    o.shape,
  );
  for (let i = 0; i < o.pairs; i++) {
    const t = 0.06 + (i / (o.pairs - 1)) * 0.92;
    const { p, d } = pointAlong(spine, t);
    const flat = cross(d, [0, 1, 0]);
    const side = Math.hypot(...flat) < 1e-3 ? ([1, 0, 0] as V3) : normalize(flat);
    const up = cross(side, d);
    const reach = o.length * Math.sin(Math.PI * Math.min(1, t * 0.85 + 0.12));
    for (const s of [-1, 1]) {
      if (rnd() < o.gaps) continue;
      const dir = normalize(
        add(add(scale(side, s), scale(d, 0.55 + rnd() * 0.25)), scale(up, o.lift + (rnd() - 0.5) * 0.3)),
      );
      const leaflet = arc(p, dir, reach * (0.8 + rnd() * 0.35), o.droop * (0.7 + rnd() * 0.6), 4);
      const w = o.width * (0.85 + rnd() * 0.3);
      b.leaf = rnd();
      b.strip(
        leaflet,
        (u) => w * Math.pow(1 - u, 0.6) * Math.min(1, u * 5 + 0.25),
        PART.frond,
        (u) => o.flex + t + u * 0.4,
        0.35,
        o.shape,
      );
    }
  }
  b.leaf = 0;
}

/** A closed, roughly round body along a short vertical axis: coconuts, pebbles. */
function lump(
  b: Builder,
  centre: V3,
  radius: number,
  flat: number,
  part: number,
  flex: number,
  wobble: number,
  seed: number,
) {
  const axis: V3[] = [];
  const radii: number[] = [];
  for (let i = 0; i <= 6; i++) {
    const q = i / 6;
    axis.push(add(centre, [0, (q - 0.5) * 2 * radius * flat, 0]));
    radii.push(Math.max(0.002, Math.sin(Math.PI * q) * radius));
  }
  b.tube(axis, radii, 9, part, () => flex, wobble, seed);
}

function palm(b: Builder) {
  const height = 4.2;
  const rings = 48;
  const path: V3[] = [];
  for (let i = 0; i <= rings; i++) {
    const t = i / rings;
    path.push([0.55 * t * t, t * height, 0.08 * Math.sin(t * 3)]);
  }
  // A flared foot, then the ridges the old fronds left, one every few centimetres.
  b.tube(
    path,
    path.map((_, i) => {
      const t = i / rings;
      return 0.15 - 0.055 * t + 0.09 * Math.exp(-t * 30) + (i % 2 ? 0.006 : 0);
    }),
    10,
    PART.trunk,
    (i) => i / rings,
    0.08,
    4,
  );
  const top = path[rings]!;
  const rnd = random(7);
  for (let k = 0; k < 5; k++) {
    const a = (k / 5) * Math.PI * 2 + rnd();
    b.leaf = rnd();
    lump(
      b,
      add(top, [Math.cos(a) * 0.17, -0.14 - rnd() * 0.1, Math.sin(a) * 0.17]),
      0.09,
      1.1,
      PART.nut,
      1,
      0.1,
      k + 1,
    );
  }
  b.leaf = 0;
  // Old fronds hang dry down the trunk under the crown.
  for (let k = 0; k < 4; k++) {
    const yaw = rnd() * Math.PI * 2;
    const spine = arc(add(top, [0, -0.05, 0]), [Math.cos(yaw), -0.7 - rnd() * 0.6, Math.sin(yaw)], 1.3, 0.3, 10);
    pinnate(b, rnd, spine, {
      pairs: 22,
      length: 0.42,
      width: 0.022,
      droop: 1.6,
      lift: -0.4,
      shape: 2,
      flex: 0.7,
      gaps: 0.3,
    });
  }
  const fronds = 16;
  for (let k = 0; k < fronds; k++) {
    const yaw = (k / fronds) * Math.PI * 2 + rnd() * 0.3;
    const rise = 0.6 - (k % 3) * 0.35 + rnd() * 0.15;
    const spine = arc(top, [Math.cos(yaw), rise, Math.sin(yaw)], 1.9 + rnd() * 0.5, 1.3 + rnd() * 0.6, 16);
    pinnate(b, rnd, spine, {
      pairs: 34,
      length: 0.62,
      width: 0.024,
      droop: 0.9,
      lift: 0.35,
      shape: 0,
      flex: 1,
      gaps: 0.05,
    });
  }
}

function fern(b: Builder) {
  const rnd = random(23);
  for (let k = 0; k < 10; k++) {
    const yaw = (k / 10) * Math.PI * 2 + rnd() * 0.5;
    const spine = arc([0, 0.02, 0], [Math.cos(yaw), 1.3 + rnd() * 0.8, Math.sin(yaw)], 0.55 + rnd() * 0.25, 1.6, 10);
    pinnate(b, rnd, spine, {
      pairs: 18,
      length: 0.15,
      width: 0.014,
      droop: 0.4,
      lift: 0.15,
      shape: 0,
      flex: 0,
      gaps: 0.03,
    });
  }
}

/** A handful of pebbles and shells, half sunk in the sand. */
function pebble(b: Builder) {
  const rnd = random(31);
  for (let k = 0; k < 7; k++) {
    const r = 0.025 + rnd() * 0.05;
    const flat = 0.4 + rnd() * 0.3;
    b.leaf = rnd();
    lump(b, [(rnd() - 0.5) * 0.6, r * flat * 0.4, (rnd() - 0.5) * 0.6], r, flat, PART.stone, 0, 0.3, k + 3);
  }
  b.leaf = 0;
}

/** Strands of weed washed up along the tide line, lying flat on the sand. */
function seaweed(b: Builder) {
  const rnd = random(37);
  for (let k = 0; k < 9; k++) {
    const x0 = (rnd() - 0.5) * 0.6;
    const z0 = (rnd() - 0.5) * 0.3;
    const yaw = (rnd() - 0.5) * 1.2;
    const len = 0.4 + rnd() * 0.5;
    const spine: V3[] = [];
    for (let i = 0; i <= 8; i++) {
      const s = i / 8;
      const wave = 0.06 * Math.sin(s * 7 + k);
      spine.push([
        x0 + Math.cos(yaw) * s * len - Math.sin(yaw) * wave,
        0.01,
        z0 + Math.sin(yaw) * s * len + Math.cos(yaw) * wave,
      ]);
    }
    b.leaf = rnd();
    b.strip(
      spine,
      (t) => (0.03 + 0.01 * Math.sin(t * 17 + k)) * (1 - t * 0.4),
      PART.leaf,
      () => 0,
      0.05,
    );
  }
  b.leaf = 0;
}

function shrub(b: Builder) {
  const rnd = random(11);
  for (let k = 0; k < 26; k++) {
    const yaw = rnd() * Math.PI * 2;
    const rise = 0.6 + rnd() * 1.4;
    const len = 0.35 + rnd() * 0.3;
    const base: V3 = [Math.cos(yaw) * 0.06, 0, Math.sin(yaw) * 0.06];
    const spine = arc(base, [Math.cos(yaw), rise, Math.sin(yaw)], len, 1.1, 6);
    b.leaf = rnd();
    b.strip(
      spine,
      (t) => 0.09 * Math.sin(Math.PI * Math.min(1, t * 1.1 + 0.05)),
      PART.leaf,
      (t) => t * 0.6,
      0.25,
    );
  }
}

function grass(b: Builder) {
  const rnd = random(5);
  for (let k = 0; k < 18; k++) {
    const yaw = rnd() * Math.PI * 2;
    const rise = 2.5 + rnd() * 3;
    const len = 0.25 + rnd() * 0.25;
    const base: V3 = [Math.cos(yaw) * 0.04, 0, Math.sin(yaw) * 0.04];
    const spine = arc(base, [Math.cos(yaw), rise, Math.sin(yaw)], len, 0.8, 5);
    b.leaf = rnd();
    b.strip(
      spine,
      () => 0.012,
      PART.leaf,
      (t) => t,
      0.2,
      1,
    );
  }
}

function driftwood(b: Builder) {
  const path: V3[] = [];
  for (let i = 0; i <= 10; i++) {
    const t = i / 10;
    path.push([t * 1.7 - 0.85, 0.07 + 0.03 * Math.sin(t * 5), 0.12 * Math.sin(t * 3.4)]);
  }
  b.tube(
    path,
    path.map((_, i) => 0.085 - 0.04 * (i / 10)),
    7,
    PART.wood,
    () => 0,
    0.25,
    3,
  );
  const branch = arc([0.25, 0.09, 0.05], [0.4, 0.5, 1], 0.45, 0.4, 4);
  b.tube(
    branch,
    branch.map((_, i) => 0.035 - 0.007 * i),
    5,
    PART.wood,
    () => 0,
  );
}

function mushroom(b: Builder) {
  const stem: V3[] = [];
  for (let i = 0; i <= 4; i++) stem.push([0.01 * Math.sin(i), (i / 4) * 0.2, 0]);
  b.tube(stem, [0.03, 0.026, 0.023, 0.022, 0.024], 7, PART.stem, () => 0);
  const profile: V3[] = [];
  const radii: number[] = [];
  for (let i = 0; i <= 6; i++) {
    const a = (i / 6) * Math.PI * 0.5;
    profile.push([0, 0.185 + Math.sin(a) * 0.075, 0]);
    radii.push(Math.max(0.004, Math.cos(a) * 0.11));
  }
  b.tube(profile, radii, 10, PART.cap, () => 0);
  const rim: { p: V3; n: V3 }[] = [];
  for (let k = 0; k <= 10; k++) {
    const ang = (k / 10) * Math.PI * 2;
    rim.push({ p: [Math.cos(ang) * 0.11, 0.185, Math.sin(ang) * 0.11], n: [0, -1, 0] });
  }
  b.cap(rim.slice().reverse(), [0, 0.2, 0], [0, -1, 0], PART.cap, 0);
}

function root(b: Builder) {
  const path: V3[] = [];
  for (let i = 0; i <= 12; i++) {
    const t = i / 12;
    path.push([t * 1.4, Math.sin(t * Math.PI) * 0.12 - 0.02, 0.25 * Math.sin(t * 4)]);
  }
  b.tube(
    path,
    path.map((_, i) => 0.055 - 0.035 * (i / 12)),
    6,
    PART.wood,
    () => 0,
    0.3,
    9,
  );
}

function stalagmite(b: Builder) {
  const path: V3[] = [];
  for (let i = 0; i <= 10; i++) path.push([0.03 * Math.sin(i * 0.9), (i / 10) * 1.0, 0.02 * Math.cos(i * 1.3)]);
  b.tube(
    path,
    path.map((_, i) => 0.2 * Math.pow(1 - i / 10, 1.4) + 0.008),
    9,
    PART.stone,
    () => 0,
    0.35,
    13,
  );
}

/** A basalt column: a slightly irregular hexagonal prism with flat faces and a tilted top. */
function column(b: Builder) {
  const rnd = random(17);
  const corners: V3[] = Array.from({ length: 6 }, (_, k) => {
    const a = (k / 6) * Math.PI * 2 + (rnd() - 0.5) * 0.25;
    const r = 0.26 * (0.9 + rnd() * 0.2);
    return [Math.cos(a) * r, 0, Math.sin(a) * r];
  });
  const top = (p: V3): V3 => [p[0], 1 + p[0] * 0.12 + p[2] * 0.06, p[2]];
  for (let k = 0; k < 6; k++) {
    const a = corners[k]!;
    const c = corners[(k + 1) % 6]!;
    const a0: V3 = [a[0], -0.3, a[2]];
    const c0: V3 = [c[0], -0.3, c[2]];
    const n = normalize([(a[0] + c[0]) / 2, 0, (a[2] + c[2]) / 2]);
    for (const [p, u, v] of [
      [a0, 0, 0],
      [top(a), 1, 0],
      [c0, 0, 1],
      [c0, 0, 1],
      [top(a), 1, 0],
      [top(c), 1, 1],
    ] as const) {
      b.vertex(p, n, 0, PART.stone, u, v);
    }
    b.vertex(top([0, 0, 0]), normalize([-0.12, 1, -0.06]), 0, PART.stone, 1, 0.5);
    b.vertex(top(c), normalize([-0.12, 1, -0.06]), 0, PART.stone, 1, 1);
    b.vertex(top(a), normalize([-0.12, 1, -0.06]), 0, PART.stone, 1, 0);
  }
}

const BUILDERS: Record<PropKind, (b: Builder) => void> = {
  palm,
  shrub,
  fern,
  grass,
  pebble,
  seaweed,
  driftwood,
  mushroom,
  root,
  stalagmite,
  column,
};

/** One value per kind, made in `PROP_KINDS` order. */
function perKind<T>(f: (kind: PropKind) => T): Record<PropKind, T> {
  return {
    palm: f("palm"),
    shrub: f("shrub"),
    fern: f("fern"),
    grass: f("grass"),
    pebble: f("pebble"),
    seaweed: f("seaweed"),
    driftwood: f("driftwood"),
    mushroom: f("mushroom"),
    root: f("root"),
    stalagmite: f("stalagmite"),
    column: f("column"),
  };
}

export function buildPropMesh(): PropMesh {
  const b = new Builder();
  const ranges = perKind((kind) => {
    const first = b.count;
    b.leaf = 0;
    BUILDERS[kind](b);
    return { first, count: b.count - first };
  });
  return { vertices: new Float32Array(b.data), ranges };
}

export interface PropInstances {
  data: Float32Array;
  /** First instance and instance count of each kind. */
  ranges: Record<PropKind, { first: number; count: number }>;
}

/** Kinds that lie along the ground rather than stand on one point of it. */
const DRAPED = new Set<PropKind>(["driftwood", "root", "seaweed"]);

/** Turns a scene's clusters into instances, grouped by kind. */
export function scatterProps(clusters: readonly PropCluster[], seed: number): PropInstances {
  const rnd = random(seed * 7919 + 1);
  const byKind = new Map<PropKind, number[][]>();
  for (const c of clusters) {
    const list = byKind.get(c.kind) ?? [];
    for (let i = 0; i < c.count; i++) {
      const a = rnd() * Math.PI * 2;
      const r = Math.sqrt(rnd()) * c.spread;
      const size = c.scale[0] + (c.scale[1] - c.scale[0]) * rnd();
      const stretch = c.stretch ? c.stretch[0] + (c.stretch[1] - c.stretch[0]) * rnd() : 1;
      const shade = 0.85 + rnd() * 0.3;
      list.push([
        c.at[0] + Math.cos(a) * r,
        c.at[1] + Math.sin(a) * r,
        size,
        rnd() * Math.PI * 2,
        c.tint[0] * shade,
        c.tint[1] * shade,
        c.tint[2] * shade,
        (c.lean ?? 0) * (rnd() * 2 - 1),
        stretch,
        c.sink ?? 0,
        rnd(),
        DRAPED.has(c.kind) ? 1 : 0,
      ]);
    }
    byKind.set(c.kind, list);
  }
  const out: number[] = [];
  const ranges = perKind((kind) => {
    const list = byKind.get(kind) ?? [];
    const first = out.length / INSTANCE_FLOATS;
    for (const v of list) out.push(...v);
    return { first, count: list.length };
  });
  return { data: new Float32Array(out), ranges };
}
