// The frame's look in one typed structure, after HDRP's Volume: each component is a block of settings a
// pass reads, with `enabled` on the ones that can be switched off. A scene starts from `defaultVolume()` and
// overrides what it needs; the settings panel edits the result through `VOLUME_SCHEMA`.

export type Rgb = [number, number, number];

export const TONEMAPPERS = ["aces", "agx", "neutral", "none"] as const;
export type Tonemapper = (typeof TONEMAPPERS)[number];
export const EXPOSURE_MODES = ["automatic", "fixed"] as const;
export type ExposureMode = (typeof EXPOSURE_MODES)[number];

export interface Volume {
  /**
   * Automatic (a luminance histogram, kept between `minEv` and `maxEv`) or fixed at `ev100`; compensation
   * in stops on top of either.
   */
  exposure: { mode: ExposureMode; ev100: number; compensation: number; minEv: number; maxEv: number };
  /** A directional sun (illuminance in lux) and the atmosphere it lights. */
  sky: {
    sunAzimuth: number;
    sunElevation: number;
    sunIlluminance: number;
    sunKelvin: number;
    sunDisk: number;
    turbidity: number;
    /** Fraction of the sky under cloud. */
    clouds: number;
    skyIntensity: number;
    groundAlbedo: Rgb;
  };
  /** Screen-space ambient occlusion: hemisphere radius (m) and an exponent on the openness. */
  ambientOcclusion: { enabled: boolean; radius: number; strength: number };
  fog: {
    enabled: boolean;
    density: number;
    heightFalloff: number;
    baseHeight: number;
    albedo: Rgb;
    anisotropy: number;
  };
  heatHaze: { enabled: boolean; strength: number; scale: number; height: number };
  underwater: { enabled: boolean; tint: Rgb; density: number; ripple: number };
  godRays: { enabled: boolean; intensity: number; decay: number; length: number; threshold: number };
  bloom: { enabled: boolean; intensity: number; threshold: number; knee: number; scatter: number; tint: Rgb };
  lensFlare: { enabled: boolean; intensity: number; ghosts: number; spacing: number; halo: number; chromatic: number };
  chromaticAberration: { enabled: boolean; intensity: number };
  vignette: { enabled: boolean; intensity: number; smoothness: number; color: Rgb };
  tonemapping: { mode: Tonemapper };
  colorAdjustments: {
    postExposure: number;
    contrast: number;
    saturation: number;
    temperature: number;
    tint: number;
    colorFilter: Rgb;
  };
  liftGammaGain: { lift: Rgb; gamma: Rgb; gain: Rgb };
  filmGrain: { enabled: boolean; intensity: number; response: number };
}

export type VolumeOverrides = { [K in keyof Volume]?: Partial<Volume[K]> };

export function defaultVolume(): Volume {
  return {
    exposure: { mode: "automatic", ev100: 14, compensation: 0, minEv: 9, maxEv: 15.5 },
    sky: {
      sunAzimuth: 35,
      sunElevation: 38,
      sunIlluminance: 100000,
      sunKelvin: 5600,
      sunDisk: 1.2,
      turbidity: 2.5,
      clouds: 0.35,
      skyIntensity: 1,
      groundAlbedo: [0.3, 0.28, 0.25],
    },
    ambientOcclusion: { enabled: true, radius: 0.45, strength: 1.4 },
    fog: {
      enabled: true,
      density: 0.004,
      heightFalloff: 0.25,
      baseHeight: 0,
      albedo: [0.75, 0.82, 0.92],
      anisotropy: 0.6,
    },
    heatHaze: { enabled: false, strength: 3, scale: 1, height: 2.5 },
    underwater: { enabled: true, tint: [0.05, 0.45, 0.55], density: 0.35, ripple: 2 },
    godRays: { enabled: true, intensity: 0.35, decay: 0.95, length: 0.85, threshold: 4 },
    bloom: { enabled: true, intensity: 0.12, threshold: 1.1, knee: 0.5, scatter: 0.7, tint: [1, 1, 1] },
    lensFlare: { enabled: true, intensity: 0.06, ghosts: 5, spacing: 0.32, halo: 0.2, chromatic: 0.3 },
    chromaticAberration: { enabled: true, intensity: 0.15 },
    vignette: { enabled: true, intensity: 0.28, smoothness: 0.45, color: [0, 0, 0] },
    tonemapping: { mode: "aces" },
    colorAdjustments: {
      postExposure: 0,
      contrast: 0.08,
      saturation: 0.05,
      temperature: 0,
      tint: 0,
      colorFilter: [1, 1, 1],
    },
    liftGammaGain: { lift: [0, 0, 0], gamma: [1, 1, 1], gain: [1, 1, 1] },
    filmGrain: { enabled: true, intensity: 0.12, response: 0.8 },
  };
}

/** `base` with `overrides` applied component by component; neither is changed. */
export function withOverrides(base: Volume, overrides: VolumeOverrides): Volume {
  const out = structuredClone(base);
  for (const key of Object.keys(overrides) as (keyof Volume)[]) {
    Object.assign(out[key], structuredClone(overrides[key]));
  }
  return out;
}

/** The scale from scene luminance (cd/m²) to the pre-exposed values the lighting passes write: 1 / (1.2 · 2^EV100). */
export function exposureScale(volume: Volume, ev100 = volume.exposure.ev100): number {
  return 1 / (1.2 * Math.pow(2, ev100 - volume.exposure.compensation));
}

export type ParamKind = "number" | "color" | "toggle" | "choice";

export interface ParamSchema {
  key: string;
  label: string;
  kind: ParamKind;
  min?: number;
  max?: number;
  step?: number;
  /** Values for a "choice". */
  choices?: readonly string[];
  /** Above 1, the low end gets more of the slider. */
  curve?: number;
}

export interface ComponentSchema {
  id: keyof Volume;
  label: string;
  params: ParamSchema[];
}

const n = (key: string, label: string, min: number, max: number, step = 0.01, curve = 1): ParamSchema => ({
  key,
  label,
  kind: "number",
  min,
  max,
  step,
  curve,
});
const c = (key: string, label: string): ParamSchema => ({ key, label, kind: "color" });

/** What the settings panel shows, in the order the frame applies it. */
export const VOLUME_SCHEMA: readonly ComponentSchema[] = [
  {
    id: "sky",
    label: "Sky and sun",
    params: [
      n("sunElevation", "Sun elevation", -5, 89, 0.5),
      n("sunAzimuth", "Sun azimuth", -180, 180, 1),
      n("sunIlluminance", "Sun (lux)", 0, 130000, 100, 2),
      n("sunKelvin", "Sun temperature (K)", 1800, 9000, 50),
      n("turbidity", "Haze", 1, 10, 0.1),
      n("clouds", "Clouds", 0, 1),
      n("skyIntensity", "Sky intensity", 0, 3),
      n("sunDisk", "Sun size (°)", 0.3, 4),
    ],
  },
  {
    id: "exposure",
    label: "Exposure",
    params: [
      { key: "mode", label: "Mode", kind: "choice", choices: EXPOSURE_MODES },
      n("ev100", "Fixed EV100", 2, 17, 0.1),
      n("compensation", "Compensation", -4, 4, 0.1),
      n("minEv", "Lowest EV100", 2, 17, 0.1),
      n("maxEv", "Highest EV100", 2, 17, 0.1),
    ],
  },
  {
    id: "ambientOcclusion",
    label: "Ambient occlusion",
    params: [n("radius", "Radius (m)", 0.1, 2), n("strength", "Strength", 0.5, 4)],
  },
  {
    id: "fog",
    label: "Fog",
    params: [
      n("density", "Density", 0, 0.05, 0.0005, 2),
      n("heightFalloff", "Height falloff", 0, 2),
      n("baseHeight", "Base height", -2, 6),
      n("anisotropy", "Forward scatter", 0, 0.95),
      c("albedo", "Colour"),
    ],
  },
  {
    id: "heatHaze",
    label: "Heat haze",
    params: [n("strength", "Strength", 0, 10, 0.1), n("scale", "Scale", 0.2, 4), n("height", "Height", 0, 6)],
  },
  {
    id: "underwater",
    label: "Underwater",
    params: [n("density", "Density", 0, 2), n("ripple", "Ripple", 0, 6), c("tint", "Tint")],
  },
  {
    id: "godRays",
    label: "God rays",
    params: [
      n("intensity", "Intensity", 0, 2),
      n("decay", "Decay", 0.8, 1, 0.001),
      n("length", "Length", 0.2, 1),
      n("threshold", "Threshold", 0, 20, 0.1),
    ],
  },
  {
    id: "bloom",
    label: "Bloom",
    params: [
      n("intensity", "Intensity", 0, 1),
      n("threshold", "Threshold", 0, 8, 0.05),
      n("knee", "Knee", 0, 1),
      n("scatter", "Scatter", 0, 1),
      c("tint", "Tint"),
    ],
  },
  {
    id: "lensFlare",
    label: "Lens flare",
    params: [
      n("intensity", "Intensity", 0, 2),
      n("ghosts", "Ghosts", 1, 8, 1),
      n("spacing", "Spacing", 0.05, 0.6),
      n("halo", "Halo", 0, 2),
      n("chromatic", "Fringe", 0, 2),
    ],
  },
  { id: "chromaticAberration", label: "Chromatic aberration", params: [n("intensity", "Intensity", 0, 1)] },
  {
    id: "vignette",
    label: "Vignette",
    params: [n("intensity", "Intensity", 0, 1), n("smoothness", "Smoothness", 0.05, 1), c("color", "Colour")],
  },
  {
    id: "tonemapping",
    label: "Tonemapping",
    params: [{ key: "mode", label: "Mode", kind: "choice", choices: TONEMAPPERS }],
  },
  {
    id: "colorAdjustments",
    label: "Colour adjustments",
    params: [
      n("postExposure", "Post exposure", -3, 3, 0.05),
      n("contrast", "Contrast", -0.5, 0.6),
      n("saturation", "Saturation", -1, 1),
      n("temperature", "Temperature", -1, 1),
      n("tint", "Tint", -1, 1),
      c("colorFilter", "Colour filter"),
    ],
  },
  {
    id: "liftGammaGain",
    label: "Lift, gamma, gain",
    params: [c("lift", "Lift"), c("gamma", "Gamma"), c("gain", "Gain")],
  },
  {
    id: "filmGrain",
    label: "Film grain",
    params: [n("intensity", "Intensity", 0, 1), n("response", "Response", 0, 1)],
  },
];

/** Whether a component can be switched off. */
export function hasEnabled(component: object): component is { enabled: boolean } {
  return "enabled" in component;
}
