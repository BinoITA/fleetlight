import { NextRequest, NextResponse } from 'next/server';
import { getDb, tsToMs } from '@/lib/db';

export const dynamic = 'force-dynamic';

interface MachineRow {
  id: string;
  name: string;
}

interface MetricRow {
  machine_id: string;
  cpu_percent: number | null;
  gpu_percent: number | null;
  timestamp: string;
}

export async function GET(req: NextRequest) {
  const minutes = Math.max(1, Math.min(120, parseInt(req.nextUrl.searchParams.get('minutes') || '10', 10)));

  try {
    const db = getDb();
    const machines = db.prepare('SELECT id, name FROM machines').all() as MachineRow[];
    const machineNames = new Map(machines.map(m => [m.id, m.name]));

    // The metrics table mixes ISO-with-Z (app inserts) and "YYYY-MM-DD HH:MM:SS"
    // (any path that fell back to CURRENT_TIMESTAMP). Use SQLite's own datetime()
    // for the cutoff so the comparison is format-agnostic.
    const rows = db.prepare(`
      SELECT machine_id, cpu_percent, gpu_percent, timestamp
      FROM metrics
      WHERE timestamp >= datetime('now', '-' || ? || ' minutes')
      ORDER BY timestamp ASC
    `).all(minutes) as MetricRow[];

    // Bucket rows into points keyed by timestamp string. Each point is one chart row.
    // tsToMs normalizes the SQLite "no Z" / app-written "ISO with Z" mismatch.
    const pointsByTime = new Map<string, Record<string, number | string>>();
    for (const r of rows) {
      const t = new Date(tsToMs(r.timestamp)).toLocaleTimeString('en-US', {
        hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit',
      });
      const machineName = machineNames.get(r.machine_id);
      if (!machineName) continue;
      let point = pointsByTime.get(t);
      if (!point) {
        point = { time: t };
        pointsByTime.set(t, point);
      }
      if (r.cpu_percent != null) point[`${machineName} CPU`] = Math.round(r.cpu_percent);
      if (r.gpu_percent != null) point[`${machineName} GPU`] = Math.round(r.gpu_percent);
    }

    return NextResponse.json(Array.from(pointsByTime.values()));
  } catch (err) {
    return NextResponse.json({ error: 'Failed to fetch metrics' }, { status: 500 });
  }
}
