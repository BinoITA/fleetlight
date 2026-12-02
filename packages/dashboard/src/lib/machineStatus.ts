import type Database from 'better-sqlite3';
import { tsToMs } from './db';
import { machineInventory } from './machineInventory';
import type { MachineStatus } from '@fleetlight/shared';

// Every machine with its live/lagging/silent/down status and latest metrics:
// the body of GET /api/machines, also called in-process by the MCP server's
// <mcpName>.fleet_status tool (no loopback HTTP).

const OFFLINE_THRESHOLD_MS = 15000; // 15s — 3 missed pushes at 5s cadence
const LAGGING_THRESHOLD_MS = 30000; // 30s — beyond grace, still hopeful
const HEARTBEAT_DEAD_THRESHOLD_MS = 120000; // 2min — heartbeat itself stale → consider host/agent down

// Fixed query count: machines, backends, model counts (lib/machineInventory.ts,
// shared with the SSE state stream), plus one indexed LIMIT-1 metrics seek per
// machine. Rows are grouped in-memory by machine_id, then assembled into the
// response.
interface MachineRow {
  id: string; name: string; ip: string; vpn_ip: string | null; lan_ip: string | null; site: string | null; port: number;
  user: string | null; specs: string | null; created_at: string;
  last_heartbeat_at: string | null; code_mtime: string | null;
  boot_at: string | null;
}
interface MetricRow {
  machine_id: string;
  cpu_percent: number; gpu_percent: number | null;
  ram_used_gb: number; ram_total_gb: number;
  disk_used_gb: number | null; disk_total_gb: number | null;
  gpu_temp_c: number | null; cpu_temp_c: number | null;
  gpu_mem_used_gb: number | null; gpu_mem_total_gb: number | null;
  net_in_bytes: number; net_out_bytes: number;
  timestamp: string;
}

export function listMachineStatuses(db: Database.Database): MachineStatus[] {
  const now = Date.now();

  const machines = db.prepare('SELECT * FROM machines ORDER BY name').all() as MachineRow[];

  // Latest metric per machine: one indexed LIMIT-1 seek each via
  // idx_metrics_machine_time. A ROW_NUMBER() window query here scanned the
  // entire metrics table (5s push × N machines × 7 days ≈ 300ms of blocked
  // event loop per poll) — same fix as state/stream/route.ts.
  const latestStmt = db.prepare(
    'SELECT * FROM metrics WHERE machine_id = ? ORDER BY timestamp DESC LIMIT 1',
  );
  const latestMetrics = machines
    .map(m => latestStmt.get(m.id) as MetricRow | undefined)
    .filter((r): r is MetricRow => r !== undefined);

  const inventoryOf = machineInventory(db);

  // Index by machine_id for O(1) lookups.
  const metricByMachine = new Map<string, MetricRow>();
  for (const m of latestMetrics) metricByMachine.set(m.machine_id, m);

  const result: MachineStatus[] = machines.map((m) => {
    const latestMetric = metricByMachine.get(m.id);

    const lastMetricTime = tsToMs(latestMetric?.timestamp);
    const lastHeartbeatTime = tsToMs(m.last_heartbeat_at);
    const metricLag = now - lastMetricTime;
    const heartbeatLag = now - (lastHeartbeatTime || lastMetricTime);

    let subStatus: 'live' | 'lagging' | 'silent' | 'down' = 'live';
    if (metricLag < OFFLINE_THRESHOLD_MS) subStatus = 'live';
    else if (metricLag < LAGGING_THRESHOLD_MS) subStatus = 'lagging';
    else if (heartbeatLag < HEARTBEAT_DEAD_THRESHOLD_MS) subStatus = 'silent';
    else subStatus = 'down';

    const isOnline = subStatus === 'live' || subStatus === 'lagging';

    return {
      id: m.id,
      name: m.name,
      ip: m.ip,
      vpnIp: m.vpn_ip || undefined,
      // Display only (lib/machineAddress.ts).
      lanIp: m.lan_ip || undefined,
      site: m.site || undefined,
      port: m.port,
      user: m.user || undefined,
      specs: m.specs ? JSON.parse(m.specs) : undefined,
      codeMtime: m.code_mtime || undefined,
      bootAt: m.boot_at || undefined,
      createdAt: m.created_at,
      status: isOnline ? 'online' : 'offline',
      subStatus,
      lastHeartbeatAt: m.last_heartbeat_at || undefined,
      lastSeen: latestMetric?.timestamp,
      latestMetrics: latestMetric ? {
        machineId: m.id,
        cpuPercent: latestMetric.cpu_percent,
        gpuPercent: latestMetric.gpu_percent,
        ramUsedGb: latestMetric.ram_used_gb,
        ramTotalGb: latestMetric.ram_total_gb,
        diskUsedGb: latestMetric.disk_used_gb,
        diskTotalGb: latestMetric.disk_total_gb,
        gpuTempC: latestMetric.gpu_temp_c,
        cpuTempC: latestMetric.cpu_temp_c,
        gpuMemUsedGb: latestMetric.gpu_mem_used_gb ?? null,
        gpuMemTotalGb: latestMetric.gpu_mem_total_gb ?? null,
        netInBytes: latestMetric.net_in_bytes,
        netOutBytes: latestMetric.net_out_bytes,
        timestamp: latestMetric.timestamp,
      } : undefined,
      ...inventoryOf(m.id),
    };
  });
  return result;
}
