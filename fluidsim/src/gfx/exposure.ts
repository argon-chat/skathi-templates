/** The exposure histogram's bins, the log2 luminance (cd/m²) where the first starts, and the stops they span. */
export const EXPOSURE_HISTOGRAM = { bins: 64, low: -2, range: 20 } as const;
const LOW = EXPOSURE_HISTOGRAM.low;
const RANGE = EXPOSURE_HISTOGRAM.range;
/** The part of the histogram the exposure averages: the darkest 40% and the brightest 10% are left out. */
const PERCENTILES = [0.4, 0.9] as const;

/** The EV100 at which a scene of average luminance `lum` (cd/m²) sits at middle grey (K = 12.5). */
export function ev100FromLuminance(lum: number): number {
  return Math.log2((Math.max(lum, 1e-4) * 100) / 12.5);
}

/** The log2 average luminance of a histogram between two percentiles of its weight. */
export function histogramLog2Mean(counts: ArrayLike<number>, low = PERCENTILES[0], high = PERCENTILES[1]): number | null {
  let total = 0;
  for (let i = 0; i < counts.length; i++) total += counts[i]!;
  if (total <= 0) return null;
  const from = total * low;
  const to = total * high;
  let seen = 0;
  let sum = 0;
  let weight = 0;
  for (let i = 0; i < counts.length; i++) {
    const c = counts[i]!;
    const take = Math.max(0, Math.min(seen + c, to) - Math.max(seen, from));
    seen += c;
    if (take <= 0) continue;
    sum += take * (LOW + ((i + 0.5) / counts.length) * RANGE);
    weight += take;
  }
  return weight > 0 ? sum / weight : null;
}
