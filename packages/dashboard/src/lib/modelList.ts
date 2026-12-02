import type Database from 'better-sqlite3';
import type { ModelWithMachine } from '@fleetlight/shared';

// The model list behind GET /api/models, without the embedding flag (that
// reads gateway_requests through getDb(), so the route adds it).
//
// backendPort comes from the live model_instances row on the same machine
// whose model_names lists the model, and only falls back to the legacy
// backends table when there is none. backends keeps ONE row per (machine,
// type), so it gave every llama.cpp model on a host the same port — the
// Overview pills and the Models page curl block showed :8097 for servers on
// :8081 and :8096. Lowest port wins if two live servers list it.

export function listModels(db: Database.Database): ModelWithMachine[] {
  const models = db.prepare(`
    SELECT
      m.*,
      ma.name as machine_name,
      ma.ip as machine_ip,
      ma.vpn_ip as machine_vpn_ip,
      ma.site as machine_site,
      b.type as backend_type,
      COALESCE((
        SELECT mi.port FROM model_instances mi, json_each(mi.model_names) j
        WHERE mi.machine_id = m.machine_id AND mi.gone_at IS NULL AND j.value = m.name
        ORDER BY mi.port LIMIT 1
      ), b.port) as backend_port
    FROM models m
    JOIN machines ma ON m.machine_id = ma.id
    LEFT JOIN backends b ON m.backend_id = b.id
    ORDER BY m.status DESC, m.name
  `).all() as (Record<string, unknown>)[];

  return models.map(m => ({
    id: m.id as number,
    machineId: m.machine_id as string,
    backendId: m.backend_id as number | undefined,
    name: m.name as string,
    displayName: m.display_name as string | undefined,
    type: (m.type as string) === 'vision' ? 'vision' : 'text',
    size: m.size as string | undefined,
    quantization: m.quantization as string | undefined,
    status: m.status as 'available' | 'running' | 'loading' | 'discovered',
    source: m.source as ModelWithMachine['source'],
    fileSizeBytes: m.file_size_bytes as number | undefined,
    path: m.path as string | undefined,
    mmprojPath: (m.mmproj_path ?? undefined) as string | undefined,
    lastSeen: m.last_seen as string | undefined,
    machineName: m.machine_name as string,
    machineIp: m.machine_ip as string,
    machineVpnIp: (m.machine_vpn_ip as string | null) ?? undefined,
    machineSite: (m.machine_site as string | null) || undefined,
    backendType: (m.backend_type || (m.source ? 'disk' : 'ollama')) as ModelWithMachine['backendType'],
    backendPort: (m.backend_port || 0) as number,
  }));
}
