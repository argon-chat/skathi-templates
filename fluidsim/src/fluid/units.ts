// The solver runs in grid cells and its own time unit; the scenes and the UI speak metres and seconds.

import type { Vec3 } from "../gfx/math";

/** Solver time per substep: the MLS-MPM step the constitutive parameters are tuned for. */
export const SOLVER_DT = 0.2;
export const FIXED_POINT = 1e6;

export const QUALITY = {
  low: 0.1,
  medium: 0.085,
  high: 0.07,
  ultra: 0.056,
} as const;
export type Quality = keyof typeof QUALITY;

/** Grid nodes on each axis for a domain of `size` metres at `cell` metres a cell. */
export function gridSize(size: Vec3, cell: number): Vec3 {
  return size.map((s) => Math.ceil(s / cell) + 1) as Vec3;
}

/** Seconds of real time one solver time unit stands for. */
export function secondsPerUnit(frameSeconds: number, substeps: number, timeScale: number): number {
  return (frameSeconds * timeScale) / (substeps * SOLVER_DT);
}

/** Gravity in cells per solver unit², negative down. */
export function gravityCells(gravity: number, cell: number, unit: number): number {
  return (-gravity / cell) * unit * unit;
}

/** A speed in m/s as cells per solver unit. */
export function speedCells(metresPerSecond: number, cell: number, unit: number): number {
  return (metresPerSecond / cell) * unit;
}

/** The wave paddle at time `t` (s): its x in cells and its speed in cells per unit. */
export function paddle(t: number, amplitude: number, period: number, cell: number, unit: number, margin: number) {
  const w = (2 * Math.PI) / period;
  const x = margin + ((1 - Math.cos(w * t)) / 2) * (amplitude / cell);
  const v = ((Math.sin(w * t) * w) / 2) * (amplitude / cell) * unit;
  return { x, v };
}

/** How many particles an emitter of `rate` per second adds this substep, carrying the fraction over. */
export class EmitAccumulator {
  #carry = 0;

  take(rate: number, seconds: number): number {
    this.#carry += rate * seconds;
    const n = Math.floor(this.#carry);
    this.#carry -= n;
    return n;
  }

  reset() {
    this.#carry = 0;
  }
}
