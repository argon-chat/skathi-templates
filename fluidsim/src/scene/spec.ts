import type { OrbitPose } from "../gfx/camera";
import type { Vec3 } from "../gfx/math";
import type { Rgb, VolumeOverrides } from "../gfx/volume";
import type { PropCluster } from "./props";

export const SCENE_IDS = ["water", "slime", "lava"] as const;
export type SceneId = (typeof SCENE_IDS)[number];
export const STYLE: Record<SceneId, number> = { water: 0, slime: 1, lava: 2 };

export const MAX_OBSTACLES = 8;

export const ROCK_KIND = { boulder: 0, layered: 1, basalt: 2 } as const;
export type RockKind = keyof typeof ROCK_KIND;

export interface Rock {
  centre: Vec3;
  radius: number;
  /** Ellipsoid scale on each axis. */
  scale: Vec3;
  /** Weathering: displacement over the smallest radius. */
  roughness: number;
  kind?: RockKind;
  /** Fracture cracks, 0 none to 1 many. */
  cracks?: number;
  /** Bed thickness of layered rock (m). */
  bed?: number;
  /** Turn about y and tilt (radians); random when left out. */
  turn?: number;
  tilt?: number;
}

/** Rocks scattered over a zone of the land. */
export interface RockScatter {
  kind: RockKind;
  zone: "rim" | "shore" | "beach" | "land" | "anywhere";
  count: number;
  /** Radius range (m); small ones are more common. */
  size: [number, number];
  roughness: number;
  cracks: number;
  bed?: number;
  /** Height over width. */
  flatten?: number;
  /** How close two rocks may come, as a fraction of their radii summed. */
  overlap?: number;
  /** Scatter around this point (x, z) within `spread` instead of over the whole near box. */
  at?: [number, number];
  spread?: number;
}

/** The simulated basin's ground: the part of the land the fluid runs over. */
export interface Basin {
  floor: number;
  rim: number;
  rimSoftness: number;
  noise: number;
  centre: [number, number];
  half: [number, number];
  corner: number;
  shelfStart: number;
  shelfSlope: number;
  noiseScale: number;
  /** How far the -x side opens to the sea, 0 to 1. */
  mouth: number;
}

/** The solid world: what `landscape.ts` builds and `field.slang` evaluates. */
export interface Terrain {
  seed: number;
  /** World y of the open sea; -1e4 without one. */
  seaLevel: number;
  basin: Basin;
  /** The land around the basin. */
  land: "coast" | "hollow" | "flank";
  /** Height of the hills inland (m). */
  relief: number;
  /** The box the detailed meshes and the collision volume cover. */
  near: { min: Vec3; max: Vec3 };
  rocks: Rock[];
  scatter: RockScatter[];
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

/** Where each surface layer shows (see `surfaces.ts`). */
export interface SurfaceMix {
  /** World heights between which rock turns to its low layer: fully above the first, fully below the second. */
  lowBand: [number, number];
  /** Cover (moss, soil, ash) on the tops of rocks, 0 to 1. */
  coverOnRock: number;
  /** Floor (sand, ash) settled in hollows on rocks, 0 to 1. */
  dust: number;
  /** Gravel patches on the ground, 0 to 1. */
  gravel: number;
  /** Height above which the ground turns to cover, and how much of it does. */
  coverFrom: number;
  cover: number;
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
  terrain: Terrain;
  /** The simulation domain in world space. */
  domainMin: Vec3;
  domainSize: Vec3;
  /** Where the fluid starts. */
  fill: Box[];
  fillTemperature: number;
  material: Material;
  look: Look;
  surfaces: SurfaceMix;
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

/** Samples on a side of every scene's height field and the metres it spans. */
export const HEIGHTFIELD = { size: 1024, extent: 512 } as const;

/** The numbers of `SceneShape`, field by field, for a struct writer. */
export function shapeFields(t: Terrain, style: number, volume: Box, obstacles: readonly { centre: Vec3; radius: number }[]) {
  const obs = obstacles.slice(0, MAX_OBSTACLES);
  return {
    boundsMin: [...volume.min, style],
    boundsMax: [...volume.max, t.seed],
    heights: [0, 0, HEIGHTFIELD.extent, HEIGHTFIELD.size],
    sea: [t.seaLevel, 0, 0, 0],
    obstacles: obs.flatMap((o) => [...o.centre, o.radius]),
    counts: [0, obs.length, 0, 0],
  };
}

/** The numbers of `SceneLook`. */
export function lookFields(
  look: Look,
  mix: SurfaceMix,
  tiles: readonly number[],
  style: number,
  domainMin: Vec3,
  cell: number,
  grid: Vec3,
  paddle = -1e4,
) {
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
    rockLayers: [...mix.lowBand, mix.coverOnRock, mix.dust],
    groundLayers: [mix.gravel, mix.coverFrom, mix.cover, 0],
    tiles: tiles.slice(0, 4),
    moreTiles: [...tiles.slice(4, 7), 0],
  };
}
