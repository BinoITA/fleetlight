// packages/dashboard/src/lib/analytics/percentile.ts

// Nearest-rank percentile over an ALREADY-SORTED ascending array. Extracted
// from the gateway analytics route so every analytics aggregation shares one
// definition. SQLite has no PERCENTILE function; we compute in JS at our
// (small) volumes.
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx];
}
