/** A number with as many decimals as `step` has. */
export function formatNumber(value: number, step = 0.01): string {
  const decimals = step >= 1 ? 0 : Math.min(4, Math.ceil(-Math.log10(step) - 1e-9));
  return value.toFixed(decimals);
}

/** Particle counts as 84.2k. */
export function formatCount(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n);
}

export function formatMs(ms: number | undefined): string {
  return ms === undefined ? "–" : ms >= 10 ? ms.toFixed(1) : ms.toFixed(2);
}
