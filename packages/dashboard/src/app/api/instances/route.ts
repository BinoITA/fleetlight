import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import type { ModelInstanceRow } from '@fleetlight/shared';

// Reads request.url (query filters) — declare dynamic so `next build` doesn't
// attempt a static prerender and log a DYNAMIC_SERVER_USAGE error every deploy.
export const dynamic = 'force-dynamic';

// Returns running inference endpoints, joined with machine name/IP. One row per
// (machine, port). Supports ?machineId= and ?backend= filters. Sorted by machine
// then by port for stable rendering.
export async function GET(req: NextRequest) {
  try {
    const db = getDb();
    const url = new URL(req.url);
    const machineId = url.searchParams.get('machineId');
    const backend = url.searchParams.get('backend');

    // Hide rows that have dropped out of the agent's push. They'll be
    // hard-deleted 120s later by cleanupStaleInstances; in the meantime the
    // model_instance_stopped event captures the transition. Callers can pass
    // ?includeGone=1 to surface them (used by the /events page).
    const includeGone = url.searchParams.get('includeGone') === '1';

    const filters: string[] = [];
    const params: unknown[] = [];
    if (machineId) { filters.push('mi.machine_id = ?'); params.push(machineId); }
    if (backend)   { filters.push('mi.backend = ?');    params.push(backend); }
    if (!includeGone) filters.push('mi.gone_at IS NULL');
    const where = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';

    const rows = db.prepare(`
      SELECT
        mi.machine_id, mi.port, mi.backend, mi.pid, mi.endpoint,
        mi.model_names, mi.loaded_model_names, mi.context_length,
        mi.ram_mb, mi.gpu_mb, mi.started_at,
        mi.detection_method, mi.supervisor, mi.cmdline, mi.first_seen, mi.last_seen,
        ma.name AS machine_name, ma.ip AS machine_ip, ma.vpn_ip AS machine_vpn_ip
      FROM model_instances mi
      JOIN machines ma ON ma.id = mi.machine_id
      ${where}
      ORDER BY ma.name, mi.port
    `).all(...params) as Record<string, unknown>[];

    const result: ModelInstanceRow[] = rows.map(r => ({
      machineId: r.machine_id as string,
      machineName: r.machine_name as string,
      machineIp: r.machine_ip as string,
      machineVpnIp: (r.machine_vpn_ip as string | null) ?? undefined,
      port: r.port as number,
      backend: r.backend as ModelInstanceRow['backend'],
      pid: (r.pid as number | null) ?? undefined,
      endpoint: r.endpoint as string,
      modelNames: parseJsonArray(r.model_names),
      loadedModelNames: r.loaded_model_names ? parseJsonArray(r.loaded_model_names) : undefined,
      contextLength: (r.context_length as number | null) ?? undefined,
      ramMb: (r.ram_mb as number | null) ?? undefined,
      gpuMb: (r.gpu_mb as number | null) ?? undefined,
      startedAt: (r.started_at as string | null) ?? undefined,
      detectionMethod: r.detection_method as ModelInstanceRow['detectionMethod'],
      supervisor: (r.supervisor as ModelInstanceRow['supervisor'] | null) ?? undefined,
      cmdline: (r.cmdline as string | null) ?? undefined,
      firstSeen: r.first_seen as string,
      lastSeen: r.last_seen as string,
    }));

    return NextResponse.json(result);
  } catch (err) {
    console.error('[api/instances] failed:', err);
    return NextResponse.json({ error: 'Failed to fetch instances' }, { status: 500 });
  }
}

function parseJsonArray(val: unknown): string[] {
  if (typeof val !== 'string') return [];
  try {
    const parsed = JSON.parse(val);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}
