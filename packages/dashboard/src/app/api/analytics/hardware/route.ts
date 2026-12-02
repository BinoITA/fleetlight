// packages/dashboard/src/app/api/analytics/hardware/route.ts
import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';

// Per-machine hardware utilization for /analytics. Reads the high-frequency
// `metrics` table (5s push, 7-day retention) and downsamples to 15-minute
// average buckets in SQL so the payload stays light (~670 pts/machine/7d).
// Always bounded to 7 days (the retention window) regardless of the page's
// range selector. `metrics.timestamp` is CURRENT_TIMESTAMP format
// ('YYYY-MM-DD HH:MM:SS', UTC), so strftime('%s', …) is exact.

// This route reads no request params, so Next would statically prerender it at
// build time and serve a frozen snapshot under `next start`. Force dynamic so
// every request returns live metrics.
export const dynamic = 'force-dynamic';

const BUCKET_SECONDS = 900; // 15 minutes

interface HardwarePoint {
  t: number; // bucket start, ms epoch
  cpuPct: number | null;
  gpuPct: number | null;
  ramUsedGb: number | null;
  ramTotalGb: number | null;
  gpuTempC: number | null;
  diskUsedGb: number | null;
  diskTotalGb: number | null;
}

function round1(v: number | null): number | null {
  return v == null ? null : Math.round(v * 10) / 10;
}

export async function GET(_req: NextRequest) {
  const db = getDb();

  const buckets = db.prepare(`
    SELECT
      machine_id AS machineId,
      (CAST(strftime('%s', timestamp) AS INTEGER) / ${BUCKET_SECONDS}) * ${BUCKET_SECONDS} AS bucket,
      AVG(cpu_percent)   AS cpuPct,
      AVG(gpu_percent)   AS gpuPct,
      AVG(ram_used_gb)   AS ramUsedGb,
      MAX(ram_total_gb)  AS ramTotalGb,
      AVG(gpu_temp_c)    AS gpuTempC,
      AVG(disk_used_gb)  AS diskUsedGb,
      MAX(disk_total_gb) AS diskTotalGb
    FROM metrics
    WHERE timestamp >= datetime('now', '-7 days')
    GROUP BY machine_id, bucket
    ORDER BY machine_id, bucket
  `).all() as Array<{
    machineId: string; bucket: number;
    cpuPct: number | null; gpuPct: number | null;
    ramUsedGb: number | null; ramTotalGb: number | null;
    gpuTempC: number | null; diskUsedGb: number | null; diskTotalGb: number | null;
  }>;

  const summaries = db.prepare(`
    SELECT
      machine_id AS machineId,
      MAX(gpu_percent) AS peakGpuPct,
      AVG(gpu_percent) AS avgGpuPct,
      MAX(gpu_temp_c)  AS peakGpuTempC,
      MAX(ram_used_gb) AS peakRamUsedGb
    FROM metrics
    WHERE timestamp >= datetime('now', '-7 days')
    GROUP BY machine_id
  `).all() as Array<{
    machineId: string;
    peakGpuPct: number | null; avgGpuPct: number | null;
    peakGpuTempC: number | null; peakRamUsedGb: number | null;
  }>;

  const names = db.prepare('SELECT id, name FROM machines').all() as { id: string; name: string }[];
  const nameById = new Map(names.map(n => [n.id, n.name]));
  const summaryById = new Map(summaries.map(s => [s.machineId, s]));

  const pointsByMachine = new Map<string, HardwarePoint[]>();
  for (const b of buckets) {
    const list = pointsByMachine.get(b.machineId) ?? [];
    list.push({
      t: b.bucket * 1000,
      cpuPct: round1(b.cpuPct), gpuPct: round1(b.gpuPct),
      ramUsedGb: round1(b.ramUsedGb), ramTotalGb: round1(b.ramTotalGb),
      gpuTempC: round1(b.gpuTempC), diskUsedGb: round1(b.diskUsedGb), diskTotalGb: round1(b.diskTotalGb),
    });
    pointsByMachine.set(b.machineId, list);
  }

  const machines = Array.from(pointsByMachine.entries()).map(([machineId, points]) => {
    const s = summaryById.get(machineId);
    return {
      machineId,
      machineName: nameById.get(machineId) ?? machineId,
      points,
      summary: {
        peakGpuPct: round1(s?.peakGpuPct ?? null),
        avgGpuPct: round1(s?.avgGpuPct ?? null),
        peakGpuTempC: round1(s?.peakGpuTempC ?? null),
        peakRamUsedGb: round1(s?.peakRamUsedGb ?? null),
      },
    };
  });

  return NextResponse.json({ machines });
}
