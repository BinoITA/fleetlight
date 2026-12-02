// Small utilities used across Overview + Models. Kept in one tiny module so
// machine-color stays consistent across charts/pills/cards and fit heuristics
// don't drift between consumers.

import type { MachineStatus } from '@fleetlight/shared';

// Stable per-machine hue so the same machine reads the same color across the
// Overview chart, the per-machine detail chart, and any future chart. Uses a
// simple FNV-style hash on the machine id — fast, no deps, no collisions in
// practice for the ~3-host fleet.
//
// Returns hsl() strings so callers can tune saturation/lightness without
// changing the underlying assignment.
export function machineHue(machineId: string): number {
  let h = 2166136261;
  for (let i = 0; i < machineId.length; i++) {
    h ^= machineId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  // 360 colors, but tilt away from the murky 30-60 (yellow) and 165-195 (cyan-tinted)
  // bands by spreading the hash across a 320-degree window starting at red.
  return ((h >>> 0) % 320 + 360) % 360;
}

export function machineColor(machineId: string, opts: { variant?: 'cpu' | 'gpu' } = {}): string {
  const h = machineHue(machineId);
  // CPU = saturated, GPU = same hue but slightly desaturated + lighter, so they
  // stay distinguishable on a single chart without picking a second hue per machine.
  if (opts.variant === 'gpu') return `hsl(${h}, 55%, 55%)`;
  return `hsl(${h}, 70%, 38%)`;
}

// "Will this model fit?" heuristic.
//
// LLM RAM footprint ≈ file size × ~1.25-1.4 (weights + KV cache + activations).
// We use 1.3 as the realistic-but-not-paranoid middle. macOS unified memory is
// shared with the OS so we cap free at 90% of (total - used).
//
// The signal here is advisory — a "no-fit" badge doesn't prevent launch, it just
// flags "expect OOM". Better to undersell than to suggest a 70B model will fit
// in 32 GB.
export type FitVerdict = 'fits' | 'tight' | 'no-fit' | 'unknown';

export function estimateFit(modelBytes: number | undefined, machine: MachineStatus): FitVerdict {
  if (!modelBytes || modelBytes <= 0) return 'unknown';
  const m = machine.latestMetrics;
  if (!m || !m.ramTotalGb || m.ramTotalGb <= 0) return 'unknown';

  const freeGb = Math.max(0, m.ramTotalGb - m.ramUsedGb);
  const headroomGb = freeGb * 0.9; // leave the OS some breathing room
  const neededGb = (modelBytes / (1024 ** 3)) * 1.3;

  if (neededGb > headroomGb) return 'no-fit';
  if (neededGb > headroomGb * 0.8) return 'tight';
  return 'fits';
}

// "Does this model have a comfortable home on any online machine right now?"
// Used by the Best-fit badge — only flag models that have a generous fit on at
// least one machine; tight or no-fit doesn't earn the badge.
export function findBestFitMachine(
  modelBytes: number | undefined,
  machines: MachineStatus[],
): MachineStatus | null {
  if (!modelBytes) return null;
  const candidates = machines
    .filter(m => m.status === 'online' && estimateFit(modelBytes, m) === 'fits')
    .sort((a, b) => {
      const freeA = (a.latestMetrics?.ramTotalGb ?? 0) - (a.latestMetrics?.ramUsedGb ?? 0);
      const freeB = (b.latestMetrics?.ramTotalGb ?? 0) - (b.latestMetrics?.ramUsedGb ?? 0);
      return freeB - freeA;
    });
  return candidates[0] || null;
}

// Disk-fit heuristic: simpler than RAM because there's no runtime overhead — the
// model file just has to fit on disk. We still pad by 5% because filesystems
// don't love being driven to 100% full, and macOS specifically slows down
// significantly past ~95% disk usage.
export function estimateDiskFit(modelBytes: number | undefined, machine: MachineStatus): FitVerdict {
  if (!modelBytes || modelBytes <= 0) return 'unknown';
  const m = machine.latestMetrics;
  if (!m || !m.diskTotalGb || m.diskUsedGb == null) return 'unknown';
  const freeGb = Math.max(0, m.diskTotalGb - m.diskUsedGb);
  const usableGb = freeGb * 0.95;
  const neededGb = modelBytes / (1024 ** 3);
  if (neededGb > usableGb) return 'no-fit';
  if (neededGb > usableGb * 0.85) return 'tight';
  return 'fits';
}
