// What each scene's surface textures are made of (baked by `shaders/surfaces.slang`). Every scene fills
// the same seven slots, which the scenery and prop shaders pick between by role.

import type { Rgb } from "../gfx/volume";
import type { SceneId } from "./spec";

export const SURFACE_KIND = {
  rock: 0,
  rockWet: 1,
  sand: 2,
  gravel: 3,
  cover: 4,
  bark: 5,
  leaf: 6,
  basalt: 7,
  ash: 8,
  crust: 9,
} as const;

/** The slots, in array-layer order. */
export const SURFACE_SLOTS = ["rock", "rockLow", "floor", "gravel", "cover", "bark", "leaf"] as const;
export type SurfaceSlot = (typeof SURFACE_SLOTS)[number];

export interface SurfaceRecipe {
  kind: keyof typeof SURFACE_KIND;
  seed: number;
  base: Rgb;
  roughness: number;
  accent: Rgb;
  accentAmount: number;
  shadow: Rgb;
  shadowAmount: number;
  /** Large and small features across the tile. */
  features: [number, number];
  /** Metres of relief from height 0 to 1, and the tile's size in metres. */
  relief: number;
  tile: number;
}

const PALM_BARK: SurfaceRecipe = {
  kind: "bark",
  seed: 5,
  base: [0.3, 0.25, 0.19],
  roughness: 0.85,
  accent: [0.42, 0.42, 0.38],
  accentAmount: 0.35,
  shadow: [0.12, 0.09, 0.07],
  shadowAmount: 1,
  features: [10, 0],
  relief: 0.03,
  tile: 1,
};

const LEAF: SurfaceRecipe = {
  kind: "leaf",
  seed: 6,
  base: [0.075, 0.15, 0.035],
  roughness: 0.42,
  accent: [0.2, 0.3, 0.09],
  accentAmount: 1,
  shadow: [0.2, 0.17, 0.06],
  shadowAmount: 0.6,
  features: [14, 40],
  relief: 0.002,
  tile: 0.3,
};

export const SURFACES: Record<SceneId, Record<SurfaceSlot, SurfaceRecipe>> = {
  water: {
    rock: {
      kind: "rock",
      seed: 1,
      base: [0.24, 0.21, 0.18],
      roughness: 0.72,
      accent: [0.38, 0.31, 0.22],
      accentAmount: 0.55,
      shadow: [0.1, 0.085, 0.07],
      shadowAmount: 0.8,
      features: [5, 140],
      relief: 0.05,
      tile: 2.2,
    },
    rockLow: {
      kind: "rockWet",
      seed: 2,
      base: [0.16, 0.15, 0.13],
      roughness: 0.6,
      accent: [0, 0, 0],
      accentAmount: 0.5,
      shadow: [0.07, 0.085, 0.04],
      shadowAmount: 0.9,
      features: [5, 90],
      relief: 0.04,
      tile: 1.6,
    },
    floor: {
      kind: "sand",
      seed: 3,
      base: [0.56, 0.47, 0.34],
      roughness: 0.92,
      accent: [0.82, 0.78, 0.7],
      accentAmount: 0.08,
      shadow: [0.18, 0.16, 0.14],
      shadowAmount: 0.8,
      features: [9, 26],
      relief: 0.012,
      tile: 1.4,
    },
    gravel: {
      kind: "gravel",
      seed: 4,
      base: [0.42, 0.4, 0.37],
      roughness: 0.6,
      accent: [0.3, 0.25, 0.2],
      accentAmount: 1,
      shadow: [0.5, 0.44, 0.33],
      shadowAmount: 1,
      features: [11, 26],
      relief: 0.03,
      tile: 0.9,
    },
    cover: {
      kind: "cover",
      seed: 7,
      base: [0.12, 0.17, 0.05],
      roughness: 0.8,
      accent: [0.34, 0.22, 0.1],
      accentAmount: 0.35,
      shadow: [0.2, 0.15, 0.1],
      shadowAmount: 1,
      features: [14, 0],
      relief: 0.02,
      tile: 1.5,
    },
    bark: PALM_BARK,
    leaf: LEAF,
  },
  slime: {
    rock: {
      kind: "rock",
      seed: 11,
      base: [0.2, 0.2, 0.19],
      roughness: 0.65,
      accent: [0.15, 0.2, 0.1],
      accentAmount: 0.6,
      shadow: [0.05, 0.05, 0.045],
      shadowAmount: 0.9,
      features: [6, 120],
      relief: 0.05,
      tile: 2,
    },
    rockLow: {
      kind: "rockWet",
      seed: 12,
      base: [0.16, 0.17, 0.15],
      roughness: 0.5,
      accent: [0, 0, 0],
      accentAmount: 0,
      shadow: [0.06, 0.1, 0.03],
      shadowAmount: 1,
      features: [6, 80],
      relief: 0.04,
      tile: 1.6,
    },
    floor: {
      kind: "cover",
      seed: 13,
      base: [0.1, 0.14, 0.05],
      roughness: 0.75,
      accent: [0.3, 0.2, 0.1],
      accentAmount: 0.45,
      shadow: [0.17, 0.14, 0.11],
      shadowAmount: 1,
      features: [16, 0],
      relief: 0.02,
      tile: 1.5,
    },
    gravel: {
      kind: "gravel",
      seed: 14,
      base: [0.25, 0.25, 0.23],
      roughness: 0.6,
      accent: [0.2, 0.18, 0.15],
      accentAmount: 1,
      shadow: [0.15, 0.12, 0.09],
      shadowAmount: 1,
      features: [11, 26],
      relief: 0.03,
      tile: 0.9,
    },
    cover: {
      kind: "cover",
      seed: 15,
      base: [0.09, 0.16, 0.04],
      roughness: 0.7,
      accent: [0.25, 0.17, 0.08],
      accentAmount: 0.2,
      shadow: [0.12, 0.1, 0.08],
      shadowAmount: 1,
      features: [14, 0],
      relief: 0.025,
      tile: 1.2,
    },
    bark: { ...PALM_BARK, seed: 16, base: [0.2, 0.17, 0.13] },
    leaf: { ...LEAF, seed: 17, base: [0.06, 0.12, 0.03] },
  },
  lava: {
    rock: {
      kind: "basalt",
      seed: 21,
      base: [0.075, 0.07, 0.068],
      roughness: 0.8,
      accent: [0.16, 0.1, 0.07],
      accentAmount: 0.35,
      shadow: [0.02, 0.02, 0.02],
      shadowAmount: 1,
      features: [7, 70],
      relief: 0.05,
      tile: 2.2,
    },
    rockLow: {
      kind: "crust",
      seed: 22,
      base: [0.06, 0.055, 0.055],
      roughness: 0.45,
      accent: [0.12, 0.09, 0.08],
      accentAmount: 0.5,
      shadow: [0.015, 0.012, 0.012],
      shadowAmount: 1,
      features: [7, 8],
      relief: 0.06,
      tile: 2.5,
    },
    floor: {
      kind: "ash",
      seed: 23,
      base: [0.085, 0.08, 0.078],
      roughness: 0.95,
      accent: [0.14, 0.09, 0.07],
      accentAmount: 0.18,
      shadow: [0.3, 0.28, 0.26],
      shadowAmount: 0.7,
      features: [30, 0],
      relief: 0.015,
      tile: 1.2,
    },
    gravel: {
      kind: "gravel",
      seed: 24,
      base: [0.09, 0.075, 0.07],
      roughness: 0.75,
      accent: [0.2, 0.09, 0.06],
      accentAmount: 1,
      shadow: [0.06, 0.055, 0.05],
      shadowAmount: 1,
      features: [12, 28],
      relief: 0.035,
      tile: 1,
    },
    cover: {
      kind: "ash",
      seed: 25,
      base: [0.11, 0.1, 0.095],
      roughness: 0.95,
      accent: [0.07, 0.06, 0.06],
      accentAmount: 0.3,
      shadow: [0.35, 0.3, 0.25],
      shadowAmount: 0.5,
      features: [20, 0],
      relief: 0.02,
      tile: 1.5,
    },
    bark: { ...PALM_BARK, seed: 26, base: [0.1, 0.09, 0.08] },
    leaf: { ...LEAF, seed: 27 },
  },
};

/** Each slot's tile size (m), in slot order. */
export function surfaceTiles(scene: SceneId): number[] {
  return SURFACE_SLOTS.map((slot) => SURFACES[scene][slot].tile);
}

/** The numbers of `Recipe` in `surfaces.slang`. */
export function recipeFields(r: SurfaceRecipe) {
  return {
    kind: [SURFACE_KIND[r.kind], r.seed, 0, 0],
    base: [...r.base, r.roughness],
    accent: [...r.accent, r.accentAmount],
    shadow: [...r.shadow, r.shadowAmount],
    shape: [...r.features, r.relief, r.tile],
  };
}
