// Server-side LiteLLM gateway prober. Every PROBE_INTERVAL it asks each
// registered gateway for liveness/readiness (no auth), /model/info and
// /health (stored key), correlates deployments with the fleet (machines +
// model_instances) via correlate.ts, and keeps the result in memory for the
// /api/litellm routes. Scheduled once from getDb() like the alert evaluator.
//
// /health makes LiteLLM send a tiny test request to every deployment with
// health checks enabled, so keep the cadence modest — 60s — and let the UI's
// Refresh button trigger an immediate pass when someone is actually looking.

import { getDb, tsToMs } from '../db';
import type { LiteLLMGateway, LiteLLMGatewayStatus, Site } from '@fleetlight/shared';
import {
  correlateDeployments, summarize, parseBaseUrl, expectedDown,
  type GatewayRef, type MachineRef, type InstanceRef, type ModelInfoEntry, type HealthResponse,
} from './correlate';
import { onLitellmProbe } from '../incidents/zombieSync';

export const PROBE_INTERVAL_MS = 60_000;
const LIVENESS_TIMEOUT_MS = 4_000;
const INFO_TIMEOUT_MS = 10_000;
const HEALTH_TIMEOUT_MS = 30_000;

interface GatewayRow {
  id: number; name: string; base_url: string; api_key: string | null; site: string; machine_id: string | null; created_at: string;
}

const rowToGateway = (r: GatewayRow): LiteLLMGateway => ({
  id: r.id,
  name: r.name,
  baseUrl: r.base_url,
  site: r.site ?? '',
  machineId: r.machine_id ?? undefined,
  hasKey: !!r.api_key,
  createdAt: r.created_at,
});

// Grouped by site like the Overview's machine areas: untagged first, then
// tags A–Z (case-insensitive), then by id within a site.
export function listGateways(db = getDb()): LiteLLMGateway[] {
  const rows = db.prepare("SELECT * FROM litellm_gateways ORDER BY site != '', site COLLATE NOCASE, id").all() as GatewayRow[];
  return rows.map(rowToGateway);
}

function getRow(id: number): GatewayRow | undefined {
  return getDb().prepare('SELECT * FROM litellm_gateways WHERE id = ?').get(id) as GatewayRow | undefined;
}

export const normalizeBaseUrl = (u: string): string => u.trim().replace(/\/+$/, '').replace(/\/v1$/, '');

// Guess the fleet machine a gateway URL points at (by LAN or VPN address),
// and that machine's site tag ('' when it has none).
export function resolveGatewayMachine(baseUrl: string): { id: string; site: Site } | null {
  const p = parseBaseUrl(baseUrl);
  if (!p) return null;
  const m = getDb().prepare('SELECT id, site FROM machines WHERE ip = ? OR vpn_ip = ?').get(p.host, p.host) as { id: string; site: string | null } | undefined;
  if (!m) return null;
  return { id: m.id, site: m.site ?? '' };
}

const statuses = new Map<number, LiteLLMGatewayStatus>();
const inFlight = new Map<number, Promise<LiteLLMGatewayStatus>>();

export function getStatus(id: number): LiteLLMGatewayStatus | null {
  return statuses.get(id) ?? null;
}
export function getAllStatuses(): Record<number, LiteLLMGatewayStatus> {
  return Object.fromEntries(statuses);
}
export function clearStatus(id: number): void {
  statuses.delete(id);
}

async function getJson<T>(url: string, timeoutMs: number, key?: string | null): Promise<{ ok: true; data: T } | { ok: false; status: number; error: string }> {
  try {
    const res = await fetch(url, {
      headers: key ? { Authorization: `Bearer ${key}` } : undefined,
      signal: AbortSignal.timeout(timeoutMs),
      cache: 'no-store',
    });
    if (!res.ok) {
      try { await res.body?.cancel(); } catch { /* */ }
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    }
    return { ok: true, data: (await res.json()) as T };
  } catch (err) {
    const e = err as Error;
    return { ok: false, status: 0, error: e.name === 'TimeoutError' ? `timeout after ${timeoutMs}ms` : e.message };
  }
}

function fleetRefs(): { machines: MachineRef[]; instances: InstanceRef[] } {
  const db = getDb();
  const machines = (db.prepare('SELECT id, name, ip, vpn_ip FROM machines').all() as { id: string; name: string; ip: string; vpn_ip: string | null }[])
    .map(m => ({ id: m.id, name: m.name, ip: m.ip, vpnIp: m.vpn_ip ?? undefined }));
  const instances = (db.prepare('SELECT machine_id, port, backend, model_names FROM model_instances WHERE gone_at IS NULL').all() as { machine_id: string; port: number; backend: string; model_names: string }[])
    .map(i => {
      let names: string[] = [];
      try { const parsed = JSON.parse(i.model_names); if (Array.isArray(parsed)) names = parsed.filter((x): x is string => typeof x === 'string'); } catch { /* */ }
      return { machineId: i.machine_id, port: i.port, backend: i.backend, modelNames: names, live: true };
    });
  return { machines, instances };
}

export async function refreshGateway(id: number): Promise<LiteLLMGatewayStatus | null> {
  const pending = inFlight.get(id);
  if (pending) return pending;
  const row = getRow(id);
  if (!row) return null;
  const p = probe(row).finally(() => inFlight.delete(id));
  inFlight.set(id, p);
  return p;
}

async function probe(row: GatewayRow): Promise<LiteLLMGatewayStatus> {
  const base = row.base_url;
  const checkedAt = new Date().toISOString();
  const status: LiteLLMGatewayStatus = {
    gatewayId: row.id, checkedAt, reachable: false, ready: false, keyOk: false,
    aliasCount: 0, deployments: [], healthyCount: 0, unhealthyCount: 0, unhealthyExpectedCount: 0, healthChecked: false,
  };

  const live = await getJson<unknown>(`${base}/health/liveliness`, LIVENESS_TIMEOUT_MS);
  if (!live.ok) {
    status.error = `unreachable: ${live.error}`;
    statuses.set(row.id, status);
    return status;
  }
  status.reachable = true;

  const ready = await getJson<{ status?: string; db?: string; litellm_version?: string }>(`${base}/health/readiness`, LIVENESS_TIMEOUT_MS);
  if (ready.ok) {
    status.ready = ready.data.status === 'healthy';
    status.db = ready.data.db;
    status.version = ready.data.litellm_version;
  }

  if (!row.api_key) {
    status.error = 'no API key stored — add one to read models and health';
    statuses.set(row.id, status);
    return status;
  }

  const [info, health] = await Promise.all([
    getJson<{ data?: ModelInfoEntry[] }>(`${base}/model/info`, INFO_TIMEOUT_MS, row.api_key),
    getJson<HealthResponse>(`${base}/health`, HEALTH_TIMEOUT_MS, row.api_key),
  ]);
  if (!info.ok) {
    status.error = info.status === 401 || info.status === 403 ? 'stored API key was rejected' : `/model/info: ${info.error}`;
    statuses.set(row.id, status);
    return status;
  }
  status.keyOk = true;
  status.healthChecked = health.ok;
  if (!health.ok) status.error = `/health: ${health.error}`;

  const { machines, instances } = fleetRefs();
  const all = listGateways();
  const gateway: GatewayRef = { id: row.id, name: row.name, baseUrl: row.base_url, machineId: row.machine_id ?? undefined };
  const otherGateways: GatewayRef[] = all.filter(g => g.id !== row.id).map(g => ({ id: g.id, name: g.name, baseUrl: g.baseUrl, machineId: g.machineId }));
  status.deployments = correlateDeployments({
    gateway, otherGateways, machines, instances,
    modelInfo: info.data.data ?? [],
    health: health.ok ? health.data : null,
  });
  // Heartbeat age per machine → which targets are on an offline machine.
  const hb = new Map<string, number | null>();
  for (const r of getDb().prepare('SELECT id, last_heartbeat_at FROM machines').all() as { id: string; last_heartbeat_at: string | null }[]) {
    const ms = r.last_heartbeat_at ? tsToMs(r.last_heartbeat_at) : NaN;
    hb.set(r.id, Number.isFinite(ms) ? Date.now() - ms : null);
  }
  Object.assign(status, summarize(status.deployments, id => expectedDown(hb.get(id) ?? null)));
  statuses.set(row.id, status);
  try { onLitellmProbe(status.deployments, status.healthChecked); } catch (err) {
    console.error('[litellm] zombie tracking failed:', err instanceof Error ? err.message : err);
  }
  return status;
}

export async function refreshAll(): Promise<void> {
  const ids = listGateways().map(g => g.id);
  for (const id of [...statuses.keys()]) if (!ids.includes(id)) statuses.delete(id);
  await Promise.all(ids.map(id => refreshGateway(id).catch(err => {
    console.error(`[litellm] probe ${id} failed:`, err instanceof Error ? err.message : err);
  })));
}

let scheduled = false;
export function scheduleLitellmProbe(): void {
  if (scheduled) return;
  scheduled = true;
  setTimeout(() => { refreshAll().catch(() => { /* logged per gateway */ }); }, 3_000).unref();
  setInterval(() => { refreshAll().catch(() => { /* */ }); }, PROBE_INTERVAL_MS).unref();
}
