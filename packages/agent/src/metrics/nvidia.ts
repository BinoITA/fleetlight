// Pure parsers for `nvidia-smi --query-gpu=... --format=csv,noheader,nounits`.
// Kept free of child_process so they can be unit-tested with canned output.

export interface NvidiaGpuMetrics {
  percent: number | null;     // mean utilisation across GPUs
  tempC: number | null;       // hottest GPU
  memUsedGb: number | null;   // summed across GPUs, 1 decimal
  memTotalGb: number | null;
}

export const NVIDIA_METRICS_QUERY =
  'nvidia-smi --query-gpu=utilization.gpu,temperature.gpu,memory.used,memory.total --format=csv,noheader,nounits';
export const NVIDIA_SPEC_QUERY =
  'nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits';

const EMPTY: NvidiaGpuMetrics = { percent: null, tempC: null, memUsedGb: null, memTotalGb: null };

// nvidia-smi prints "[N/A]" or "[Not Supported]" for fields a driver can't read.
const num = (s: string | undefined): number | null => {
  if (s === undefined) return null;
  const v = parseFloat(s.trim());
  return Number.isFinite(v) ? v : null;
};
const mibToGb = (mib: number) => Math.round((mib / 1024) * 10) / 10;

// One line per GPU: "util, temp, memUsedMiB, memTotalMiB".
export function parseNvidiaSmi(stdout: string): NvidiaGpuMetrics {
  const rows = stdout
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .map(l => l.split(','))
    .filter(cols => cols.length >= 4);
  if (rows.length === 0) return { ...EMPTY };

  const utils = rows.map(r => num(r[0])).filter((v): v is number => v !== null);
  const temps = rows.map(r => num(r[1])).filter((v): v is number => v !== null);
  const used = rows.map(r => num(r[2])).filter((v): v is number => v !== null);
  const total = rows.map(r => num(r[3])).filter((v): v is number => v !== null);
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

  return {
    percent: utils.length ? Math.round((sum(utils) / utils.length) * 10) / 10 : null,
    tempC: temps.length ? Math.max(...temps) : null,
    memUsedGb: used.length ? mibToGb(sum(used)) : null,
    memTotalGb: total.length ? mibToGb(sum(total)) : null,
  };
}

// One line per GPU: "name, memTotalMiB" → "NVIDIA A40 (45 GB)" / "2× NVIDIA H100 (80 GB)".
// Returns null when nothing parses (no GPU / nvidia-smi absent) so the caller can
// report "none" instead of the old misleading "NVIDIA (via nvidia-smi)" placeholder.
export function formatGpuSpec(stdout: string): string | null {
  const rows = stdout
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .map(l => {
      const idx = l.lastIndexOf(',');
      if (idx === -1) return null;
      const name = l.slice(0, idx).trim();
      const mem = num(l.slice(idx + 1));
      return name ? { name, mem } : null;
    })
    .filter((r): r is { name: string; mem: number | null } => r !== null);
  if (rows.length === 0) return null;

  const first = rows[0];
  const label = first.mem !== null ? `${first.name} (${Math.round(first.mem / 1024)} GB)` : first.name;
  const allSame = rows.every(r => r.name === first.name && r.mem === first.mem);
  if (rows.length === 1) return label;
  return allSame ? `${rows.length}× ${label}` : rows.map(r => r.name).join(' + ');
}
