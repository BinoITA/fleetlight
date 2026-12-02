import { getDb } from './db';
import { getAuthConfig } from './auth/config';
import { AGENT_TOKEN_HEADER, deriveAgentToken } from './auth/agentToken';

export interface AgentEndpoint {
  ip: string;          // IP to use for dashboard→agent traffic (VPN preferred)
  lanIp: string;       // Original LAN IP (machines.ip) — for diagnostics
  vpnIp: string | null;
  port: number;
}

// Prefer the VPN IP when the agent has one registered. A LAN can
// periodically wedge its ARP cache between hosts:
// node fetch from one mac to another returns EHOSTUNREACH for ~minutes
// at a time even though curl can reach the host immediately after.
// WG keeps peer routing warm and bypasses the ARP path entirely. Same
// rationale as modelRouter.preferredAgentHost — kept duplicated here so
// agents.ts has no dependency on modelRouter.
export function getAgentEndpoint(machineId: string): AgentEndpoint | null {
  const db = getDb();
  const row = db.prepare('SELECT ip, vpn_ip, port FROM machines WHERE id = ?').get(machineId) as
    | { ip: string; vpn_ip: string | null; port: number }
    | undefined;
  if (!row) return null;
  return {
    ip: row.vpn_ip || row.ip,
    lanIp: row.ip,
    vpnIp: row.vpn_ip,
    port: row.port,
  };
}

export function getAgentBaseUrl(machineId: string): string | null {
  const ep = getAgentEndpoint(machineId);
  return ep ? `http://${ep.ip}:${ep.port}` : null;
}

export interface AgentFetchInit extends RequestInit {
  /** Agent base URL to use instead of looking it up (address fallback walk, SSE fan-out). */
  base?: string;
}

/**
 * The one way the dashboard calls an agent. Every dashboard → agent request
 * goes through here, so every one carries the X-Agent-Token derived for that
 * machine id, and no route can forget it. Answers 404 for an unknown machine
 * without calling out.
 */
export async function agentFetch(machineId: string, path: string, init: AgentFetchInit = {}): Promise<Response> {
  // The URL is base + path, so the path must start with one "/". "@host/..."
  // would make the agent address the userinfo of another host, and "//" or
  // "/\" read as a host in some parsers.
  if (!path.startsWith('/') || path.startsWith('//') || path.startsWith('/\\')) {
    throw new Error(`agentFetch path must start with a single "/": ${JSON.stringify(path.slice(0, 40))}`);
  }
  const { base: baseOverride, headers, ...rest } = init;
  const base = baseOverride ?? getAgentBaseUrl(machineId);
  if (!base) return Response.json({ error: 'Machine not found' }, { status: 404 });
  const h = new Headers(headers);
  h.set(AGENT_TOKEN_HEADER, deriveAgentToken(machineId, getAuthConfig().fleetSecret));
  return fetch(`${base}${path}`, { cache: 'no-store', ...rest, headers: h });
}

function agentFailure(err: unknown): { ok: false; status: number; error: string } {
  const message = err instanceof Error ? err.message : 'Unknown error';
  const isAbort = message.includes('aborted') || message.includes('abort') || (err as Error)?.name === 'TimeoutError';
  return { ok: false, status: 502, error: isAbort ? 'Agent timeout' : 'Agent unreachable' };
}

export async function proxyGet(
  machineId: string,
  path: string,
  timeoutMs = 10_000,
): Promise<{ ok: true; data: unknown } | { ok: false; status: number; error: string }> {
  const base = getAgentBaseUrl(machineId);
  if (!base) return { ok: false, status: 404, error: 'Machine not found' };
  try {
    const res = await agentFetch(machineId, path, { base, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      try { await res.body?.cancel(); } catch { /* */ }
      return { ok: false, status: res.status, error: `Agent returned ${res.status}` };
    }
    return { ok: true, data: await res.json() };
  } catch (err) {
    return agentFailure(err);
  }
}

export async function proxyPost(
  machineId: string,
  path: string,
  body: unknown,
  timeoutMs = 60_000,
): Promise<{ ok: true; data: unknown } | { ok: false; status: number; error: string }> {
  const base = getAgentBaseUrl(machineId);
  if (!base) return { ok: false, status: 404, error: 'Machine not found' };
  try {
    const res = await agentFetch(machineId, path, {
      base,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const agentError =
        data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string'
          ? (data as { error: string }).error
          : `Agent returned ${res.status}`;
      return { ok: false, status: res.status, error: agentError };
    }
    return { ok: true, data };
  } catch (err) {
    return agentFailure(err);
  }
}

interface AgentAddressRow { ip: string; vpn_ip: string | null; lan_ip: string | null; port: number }

// Every address the dashboard may use for this agent, in order: VPN (warm
// VPN routes), the registered management ip, then the LAN address the
// agent reports — the way in when its VPN routes are gone.
export function agentBaseUrls(row: AgentAddressRow): string[] {
  const hosts = [row.vpn_ip || row.ip, row.ip, row.lan_ip].filter((h): h is string => !!h);
  return [...new Set(hosts)].map(h => `http://${h}:${row.port}`);
}

// Tries each address until one answers. Any HTTP answer ends the walk: only
// network failures move on. A POST that timed out may still have reached the
// agent; its fix runner refuses a second concurrent fix (409), so a retry on
// the next address can't start the same fix twice.
export async function agentRequestWithFallback(
  machineId: string,
  path: string,
  init: { method: 'GET' | 'POST'; body?: unknown; timeoutMs: number },
): Promise<{ ok: boolean; status: number; data: unknown; via?: string }> {
  const row = getDb().prepare('SELECT ip, vpn_ip, lan_ip, port FROM machines WHERE id = ?').get(machineId) as AgentAddressRow | undefined;
  if (!row) return { ok: false, status: 404, data: { error: 'Machine not found' } };
  let last: { ok: boolean; status: number; data: unknown } = { ok: false, status: 502, data: { error: 'Agent unreachable' } };
  for (const base of agentBaseUrls(row)) {
    try {
      const res = await agentFetch(machineId, path, {
        base,
        method: init.method,
        ...(init.body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(init.timeoutMs),
      });
      let data: unknown = null;
      try { data = await res.json(); } catch { /* non-JSON body */ }
      return { ok: res.ok, status: res.status, data, via: base };
    } catch (err) {
      last = { ok: false, status: 502, data: { error: (err as Error).name === 'TimeoutError' ? 'Agent timeout' : 'Agent unreachable' } };
    }
  }
  return last;
}
