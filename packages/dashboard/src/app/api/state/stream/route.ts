import { NextRequest } from 'next/server';
import { getDb, tsToMs } from '@/lib/db';
import { machineInventory } from '@/lib/machineInventory';
import { agentFetch } from '@/lib/agents';
import type { MachineStatus } from '@fleetlight/shared';

export const dynamic = 'force-dynamic';

const TICK_MS = 5000;

interface MachineRow {
  id: string;
  name: string;
  ip: string;
  vpn_ip: string | null;
  lan_ip: string | null;
  site: string | null;
  port: number;
  user: string | null;
  specs: string | null;
  created_at: string;
  last_heartbeat_at: string | null;
}

interface MetricRow {
  cpu_percent: number;
  gpu_percent: number | null;
  ram_used_gb: number;
  ram_total_gb: number;
  disk_used_gb: number;
  disk_total_gb: number;
  gpu_temp_c: number | null;
  cpu_temp_c: number | null;
  gpu_mem_used_gb: number | null;
  gpu_mem_total_gb: number | null;
  net_in_bytes: number;
  net_out_bytes: number;
  timestamp: string;
}

async function fetchAgent<T>(machineId: string, base: string, path: string): Promise<T | null> {
  try {
    const r = await agentFetch(machineId, path, { base, signal: AbortSignal.timeout(4000) });
    if (!r.ok) return null;
    return (await r.json()) as T;
  } catch { return null; }
}

// DB-only snapshot of machines + their latest metrics. Cheap (~1ms) — no
// network fan-out. Used both by tick() and by the initial priming event so
// a fresh SSE client sees the machine list immediately rather than waiting
// for the first fan-out to complete (~4s on cold connection).
function dbMachinesSnapshot(): MachineStatus[] {
  const db = getDb();
  const machinesRaw = db.prepare('SELECT * FROM machines ORDER BY name').all() as MachineRow[];
  // One indexed LIMIT-1 seek per machine via idx_metrics_machine_time. This
  // replaced a ROW_NUMBER() window query, which scanned the entire metrics
  // table (5s push × N machines × 7 days) on every tick — the per-machine
  // seek is O(log n) each and the fleet is small.
  const latestStmt = db.prepare(
    'SELECT * FROM metrics WHERE machine_id = ? ORDER BY timestamp DESC LIMIT 1',
  );
  const inventoryOf = machineInventory(db);
  const now = Date.now();

  return machinesRaw.map(m => {
    const lm = latestStmt.get(m.id) as MetricRow | undefined;

    const lastMetricMs = tsToMs(lm?.timestamp);
    const lag = now - lastMetricMs;
    // created_at fallback: registration doesn't set last_heartbeat_at
    // (only the metrics push does), so a freshly registered machine with
    // no metric row yet would compute lag against epoch 0 and read as
    // 'down' instead of 'silent'. Keep in sync with lib/alerts/evaluator.ts.
    const heartbeatMs = tsToMs(m.last_heartbeat_at) || lastMetricMs || tsToMs(m.created_at);
    const hbLag = now - heartbeatMs;

    const subStatus: 'live' | 'lagging' | 'silent' | 'down' =
      lag < 15000 ? 'live' : lag < 30000 ? 'lagging' : hbLag < 120000 ? 'silent' : 'down';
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
      createdAt: m.created_at,
      status: isOnline ? 'online' : 'offline',
      subStatus,
      lastHeartbeatAt: m.last_heartbeat_at || undefined,
      lastSeen: lm?.timestamp,
      latestMetrics: lm ? {
        machineId: m.id,
        cpuPercent: lm.cpu_percent,
        gpuPercent: lm.gpu_percent,
        ramUsedGb: lm.ram_used_gb,
        ramTotalGb: lm.ram_total_gb,
        diskUsedGb: lm.disk_used_gb,
        diskTotalGb: lm.disk_total_gb,
        gpuTempC: lm.gpu_temp_c,
        cpuTempC: lm.cpu_temp_c,
        gpuMemUsedGb: lm.gpu_mem_used_gb ?? null,
        gpuMemTotalGb: lm.gpu_mem_total_gb ?? null,
        netInBytes: lm.net_in_bytes,
        netOutBytes: lm.net_out_bytes,
        timestamp: lm.timestamp,
      } : undefined,
      ...inventoryOf(m.id),
    };
  });
}

async function buildTickPayload(): Promise<unknown> {
  const machines = dbMachinesSnapshot();

  // Fan out to online machines for the heavy bits.
  const online = machines.filter(m => m.status === 'online');
  const fanOut = online.map(async m => {
    // Base URL comes straight from the snapshot row (VPN IP preferred — same
    // rationale as agents.ts) instead of 4 redundant machine lookups per tick.
    const base = `http://${m.vpnIp || m.ip}:${m.port}`;
    const [services, ports, containers, images, networkServices] = await Promise.all([
      fetchAgent<unknown>(m.id, base, '/api/services'),
      fetchAgent<unknown>(m.id, base, '/api/ports'),
      fetchAgent<unknown>(m.id, base, '/api/docker/containers'),
      fetchAgent<unknown>(m.id, base, '/api/docker/images'),
      fetchAgent<unknown>(m.id, base, '/api/network-services'),
    ]);
    return { id: m.id, services, ports, containers, images, networkServices };
  });
  const results = await Promise.all(fanOut);

  return {
    ts: new Date().toISOString(),
    machines,
    services: Object.fromEntries(results.map(r => [r.id, r.services])),
    ports: Object.fromEntries(results.map(r => [r.id, r.ports])),
    containers: Object.fromEntries(results.map(r => [r.id, r.containers])),
    images: Object.fromEntries(results.map(r => [r.id, r.images])),
    // null for a machine = agent didn't answer (offline mid-tick or an
    // un-updated agent 404ing) — consumers must distinguish null from [].
    networkServices: Object.fromEntries(results.map(r => [r.id, r.networkServices])),
  };
}

// Shared broadcaster: ONE tick loop serves every connected SSE client.
// Previously each client ran its own fan-out (4 agent calls × online machines
// × clients, every 5s) — with several dashboard tabs open the agents saw a
// multiple of the intended probe load. The loop starts with the first
// subscriber and stops itself when the last one disconnects.
//
// The `tick` query param is accepted for backward compatibility but no longer
// changes the cadence — the stream is shared, so the cadence is global. No
// in-repo client ever passed it.
type Subscriber = (sseChunk: string) => void;
const subscribers = new Set<Subscriber>();
let tickerActive = false;

function broadcast(data: unknown) {
  const chunk = `data: ${JSON.stringify(data)}\n\n`;
  for (const sub of subscribers) sub(chunk);
}

async function tickLoop() {
  while (subscribers.size > 0) {
    try {
      broadcast(await buildTickPayload());
    } catch { /* swallow — next tick retries */ }
    if (subscribers.size === 0) break;
    await new Promise(r => setTimeout(r, TICK_MS));
  }
  tickerActive = false;
}

function ensureTicker() {
  if (tickerActive) return;
  tickerActive = true;
  void tickLoop();
}

// Server-side aggregator. The dashboard polls each agent for /services + /ports +
// /docker/containers + /docker/images on the user's behalf, and streams a single
// snapshot per tick over SSE. One connection replaces ~12 client→agent calls per
// refresh, and all connections share one upstream fan-out (see broadcaster above).
export async function GET(req: NextRequest) {
  const stream = new ReadableStream({
    start(controller) {
      const enc = new TextEncoder();
      let cancelled = false;
      const send = (chunk: string) => {
        if (cancelled) return;
        try {
          controller.enqueue(enc.encode(chunk));
        } catch { /* connection closed */ }
      };

      // Priming event — synchronous DB read only, no agent fan-out. Without
      // this the first chunk over the wire lands ~4s after connect (the fan-out
      // hits AbortSignal.timeout on cold sockets); clients render "loading…"
      // for the full delay. The priming payload uses the same shape as a normal
      // tick but with empty services/ports/containers/images so consumers can
      // start showing machine status immediately and fill in agent-derived
      // sections when the first shared tick lands a few seconds later.
      send(`data: ${JSON.stringify({
        ts: new Date().toISOString(),
        machines: dbMachinesSnapshot(),
        services: {},
        ports: {},
        containers: {},
        images: {},
        networkServices: {},
        priming: true,
      })}\n\n`);

      subscribers.add(send);
      ensureTicker();

      // Heartbeat ping every 25s so proxies don't kill the idle stream.
      const ping = setInterval(() => {
        if (cancelled) return;
        try { controller.enqueue(enc.encode(': keepalive\n\n')); } catch { /* */ }
      }, 25_000);

      const onClose = () => {
        cancelled = true;
        subscribers.delete(send);
        clearInterval(ping);
        try { controller.close(); } catch { /* */ }
      };
      // The signal can already be aborted by the time start() runs (fast
      // navigation-away, StrictMode mount/unmount) — a listener added after
      // the fact never fires, which would leak this subscriber + ping timer
      // and keep the shared ticker alive forever.
      if (req.signal.aborted) {
        onClose();
        return;
      }
      req.signal.addEventListener('abort', onClose, { once: true });
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
    },
  });
}
