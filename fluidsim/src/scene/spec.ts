import type { OrbitPose } from "../gfx/camera";
import type { Vec3 } from "../gfx/math";
import type { Rgb, VolumeOverrides } from "../gfx/volume";
import type { PropCluster } from "./props";

export const SCENE_IDS = ["water", "slime", "lava"] as const;
export type SceneId = (typeof SCENE_IDS)[number];
export const STYLE: Record<SceneId, number> = { water: 0, slime: 1, lava: 2 };

export const MAX_ROCKS = 16;
export const MAX_OBSTACLES = 8;

export interface Rock {
  centre: Vec3;
  radius: number;
  /** Ellipsoid scale on each axis. */
  scale: Vec3;
  /** Surface displacement, metres. */
  roughness: number;
}

/** The solid world: what `terrain.slang` evaluates. */
export interface Shape {
  boundsMin: Vec3;
  boundsMax: Vec3;
  seed: number;
  floor: number;
  rim: number;
  rimSoftness: number;
  noise: number;
  basinCentre: [number, number];
  basinHalf: [number, number];
  basinCorner: number;
  shelfStart: number;
  shelfSlope: number;
  noiseScale: number;
  /** Beyond this many basin half-sizes the land falls by `farDrop`. */
  farRadius: number;
  farDrop: number;
  seaLevel: number;
  /** How far the -x side of the basin opens to the sea, 0 to 1. */
  mouth: number;
  rocks: Rock[];
}

export interface Box {
  min: Vec3;
  max: Vec3;
}

/** The fluid's constitutive parameters, in solver units (cells, solver time). */
export interface Material {
  restDensity: number;
  stiffness: number;
  viscosity: number;
  /** How far below zero pressure may pull, as a fraction of the stiffness: cohesion, stringiness. */
  cohesion: number;
  shear: number;
  /** How fast the elastic shape relaxes back to rest each step (0 elastic, 1 none). */
  relaxation: number;
  coldViscosity: number;
  crustStiffness: number;
  surfaceCooling: number;
  rockCooling: number;
  ventHeating: number;
  foamSpeed: number;
  foamStrain: number;
  foamKeep: number;
  impactFoam: number;
  friction: number;
  /** How hard the fluid clings to rock, in multiples of its weight: above 1 it hangs under overhangs. */
  adhesion: number;
  /** The largest stress a particle carries (0 no limit): keeps thick, elastic fluids stable. */
  stressLimit: number;
}

export interface Look {
  rock: Rgb;
  rockRoughness: number;
  rockAccent: Rgb;
  rockAccentAmount: number;
  bed: Rgb;
  bedRoughness: number;
  cracks: Rgb;
  cracksAmount: number;
  absorption: Rgb;
  ior: number;
  scatter: Rgb;
  scatterAmount: number;
  caustics: number;
  causticsScale: number;
  wetDarkening: number;
  surfaceRoughness: number;
  foam: number;
  foamBrightness: number;
  subsurface: number;
  refraction: number;
  lavaGlow: number;
  crustDarkness: number;
  crustScale: number;
  gloss: Rgb;
  clearcoat: number;
}

export interface Emitter {
  /** World position and radius (m). */
  at: Vec3;
  radius: number;
  /** Initial velocity, m/s. */
  velocity: Vec3;
  /** Particles a second while it runs. */
  rate: number;
  temperature: number;
  /** Seconds it runs after a reset; Infinity for always. */
  duration: number;
}

export interface Waves {
  /** Paddle travel (m) and period (s). */
  amplitude: number;
  period: number;
}

export interface SceneSpec {
  id: SceneId;
  label: string;
  shape: Shape;
  /** The simulation domain in world space. */
  domainMin: Vec3;
  domainSize: Vec3;
  /** Where the fluid starts. */
  fill: Box[];
  fillTemperature: number;
  material: Material;
  look: Look;
  emitter: Emitter | null;
  waves: Waves | null;
  /** Metres inside the +x end of the domain past which the fluid flows away; 0 keeps it all. */
  outflow: number;
  /** Palms, rocks and the like scattered around the scene. */
  props: PropCluster[];
  volume: VolumeOverrides;
  camera: OrbitPose;
  /** Height that heat haze rises from. */
  hazeBase: number;
}

/** The numbers of `SceneShape`, field by field, for a struct writer. */
export function shapeFields(shape: Shape, style: number, obstacles: readonly { centre: Vec3; radius: number }[]) {
  const rocks = shape.rocks.slice(0, MAX_ROCKS);
  const obs = obstacles.slice(0, MAX_OBSTACLES);
  return {
    boundsMin: [...shape.boundsMin, style],
    boundsMax: [...shape.boundsMax, shape.seed],
    bed: [shape.floor, shape.rim, shape.rimSoftness, shape.noise],
    basin: [...shape.basinCentre, ...shape.basinHalf],
    shelf: [shape.shelfStart, shape.shelfSlope, shape.noiseScale, shape.farRadius],
    far: [shape.seaLevel, shape.farDrop, shape.basinCorner, shape.mouth],
    rocks: rocks.flatMap((r) => [...r.centre, r.radius]),
    rockShape: rocks.flatMap((r) => [...r.scale, r.roughness]),
    obstacles: obs.flatMap((o) => [...o.centre, o.radius]),
    counts: [rocks.length, obs.length, 0, 0],
  };
}

/** The numbers of `SceneLook`. */
export function lookFields(look: Look, style: number, domainMin: Vec3, cell: number, grid: Vec3, paddle = -1e4) {
  return {
    domain: [...domainMin, cell],
    grid: [...grid, style],
    rock: [...look.rock, look.rockRoughness],
    rockAccent: [...look.rockAccent, look.rockAccentAmount],
    bed: [...look.bed, look.bedRoughness],
    cracks: [...look.cracks, look.cracksAmount],
    absorption: [...look.absorption, look.ior],
    scatter: [...look.scatter, look.scatterAmount],
    water: [look.caustics, look.causticsScale, look.wetDarkening, look.surfaceRoughness],
    foam: [look.foam, look.foamBrightness, look.subsurface, look.refraction],
    lava: [look.lavaGlow, look.crustDarkness, look.crustScale, 0],
    gloss: [...look.gloss, look.clearcoat],
    waves: [paddle, 0, 0, 0],
  };
}
