// Pure functions that turn LiteLLM's /model/info + /health responses into the
// dashboard's LiteLLMDeployment rows, resolving each deployment's api_base to
// a fleet machine (+ the inference instance detected there). No I/O — see
// probe.ts for the fetching side. Unit-tested in lib/__tests__/litellm.test.ts.

import type { LiteLLMDeployment, LiteLLMDeploymentHealth } from '@fleetlight/shared';

// Shape of one /model/info entry (only the fields we read).
export interface ModelInfoEntry {
  model_name: string;
  litellm_params?: { model?: string; api_base?: string; order?: number };
  model_info?: { id?: string };
}

export interface HealthResponse {
  healthy_endpoints?: Array<{ api_base?: string; model?: string }>;
  unhealthy_endpoints?: Array<{ api_base?: string; model?: string; error?: string }>;
}

export interface MachineRef {
  id: string;
  name: string;
  ip: string;
  vpnIp?: string;
}

// The pure side of "is this machine expected to be down": its agent has no
// fresh heartbeat, so the machine is offline and the machine_offline alert
// already owns the signal. probe.ts supplies the heartbeat ages from the DB.
export function expectedDown(heartbeatAgeMs: number | null, staleAfterMs = 2 * 60_000): boolean {
  return heartbeatAgeMs === null || heartbeatAgeMs > staleAfterMs;
}

export interface GatewayRef {
  id: number;
  name: string;
  baseUrl: string;
  machineId?: string;
}

export interface InstanceRef {
  machineId: string;
  port: number;
  backend: string;
  modelNames: string[];
  live: boolean;
}

export interface CorrelateInputs {
  gateway: GatewayRef;
  otherGateways: GatewayRef[];
  machines: MachineRef[];
  instances: InstanceRef[];
  modelInfo: ModelInfoEntry[];
  health?: HealthResponse | null;
}

export function parseBaseUrl(url: string): { host: string; port: number } | null {
  try {
    const u = new URL(url);
    const port = u.port ? parseInt(u.port, 10) : (u.protocol === 'https:' ? 443 : 80);
    return { host: u.hostname, port };
  } catch {
    return null;
  }
}

// Hosts LiteLLM-in-docker uses to reach the machine it runs on.
const SELF_HOSTS = new Set(['host.docker.internal', 'localhost', '127.0.0.1', '0.0.0.0', 'host.containers.internal']);

export function resolveTargetMachine(host: string, gateway: GatewayRef, machines: MachineRef[]): MachineRef | undefined {
  if (SELF_HOSTS.has(host)) {
    if (gateway.machineId) return machines.find(m => m.id === gateway.machineId);
    const gw = parseBaseUrl(gateway.baseUrl);
    return gw ? machines.find(m => m.ip === gw.host || m.vpnIp === gw.host) : undefined;
  }
  return machines.find(m => m.ip === host || m.vpnIp === host);
}

const normalizeApiBase = (s?: string): string => (s ?? '').trim().replace(/\/+$/, '');

function healthOf(entry: ModelInfoEntry, health?: HealthResponse | null): { health: LiteLLMDeploymentHealth; error?: string } {
  if (!health) return { health: 'unknown' };
  const base = normalizeApiBase(entry.litellm_params?.api_base);
  const model = entry.litellm_params?.model;
  const match = (e: { api_base?: string; model?: string }) => normalizeApiBase(e.api_base) === base && e.model === model;
  const bad = (health.unhealthy_endpoints ?? []).find(match);
  if (bad) return { health: 'unhealthy', error: bad.error ? String(bad.error).slice(0, 300) : undefined };
  if ((health.healthy_endpoints ?? []).some(match)) return { health: 'healthy' };
  // /health only probes deployments whose health checks are on (some
  // deployments run with health checks off) — leave those 'unknown' rather than guess.
  return { health: 'unknown' };
}

export function correlateDeployments(inp: CorrelateInputs): LiteLLMDeployment[] {
  const out: LiteLLMDeployment[] = [];
  for (const e of inp.modelInfo) {
    const apiBase = e.litellm_params?.api_base;
    const h = healthOf(e, inp.health);
    const d: LiteLLMDeployment = {
      deploymentId: e.model_info?.id,
      alias: e.model_name,
      model: e.litellm_params?.model ?? '',
      apiBase,
      order: e.litellm_params?.order,
      health: h.health,
      healthError: h.error,
    };
    const target = apiBase ? parseBaseUrl(apiBase) : null;
    if (target) {
      d.targetHost = target.host;
      d.targetPort = target.port;
      // Another registered gateway? (one gateway can forward to another)
      const via = inp.otherGateways.find(g => {
        const p = parseBaseUrl(g.baseUrl);
        return p && p.port === target.port && (p.host === target.host || (() => {
          const m = inp.machines.find(mm => mm.id === g.machineId);
          return !!m && (m.ip === target.host || m.vpnIp === target.host);
        })());
      });
      if (via) {
        d.viaGatewayId = via.id;
        d.viaGatewayName = via.name;
      }
      const machine = resolveTargetMachine(target.host, via ?? inp.gateway, via ? inp.machines : inp.machines);
      // When the hop goes through another gateway, the "machine" is that
      // gateway's host — still useful for linking, but the instance lookup
      // below would find the gateway itself, not a model server: skip it.
      if (machine) {
        d.machineId = machine.id;
        d.machineName = machine.name;
        if (!via) {
          const inst = inp.instances.find(i => i.machineId === machine.id && i.port === target.port);
          if (inst) {
            d.instanceLive = inst.live;
            d.instanceBackend = inst.backend;
            d.instanceModels = inst.modelNames;
          } else {
            d.instanceLive = false;
          }
        }
      }
    }
    out.push(d);
  }
  // Stable, readable order: by alias, then preference order, then target.
  out.sort((a, b) => a.alias.localeCompare(b.alias) || (a.order ?? 99) - (b.order ?? 99) || (a.apiBase ?? '').localeCompare(b.apiBase ?? ''));
  return out;
}

export function summarize(
  deployments: LiteLLMDeployment[],
  isExpectedDown: (machineId: string) => boolean = () => false,
): { aliasCount: number; healthyCount: number; unhealthyCount: number; unhealthyExpectedCount: number } {
  const unhealthy = deployments.filter(d => d.health === 'unhealthy');
  return {
    aliasCount: new Set(deployments.map(d => d.alias)).size,
    healthyCount: deployments.filter(d => d.health === 'healthy').length,
    unhealthyCount: unhealthy.length,
    unhealthyExpectedCount: unhealthy.filter(d => !!d.machineId && isExpectedDown(d.machineId)).length,
  };
}
