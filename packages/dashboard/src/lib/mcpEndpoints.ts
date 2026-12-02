import type Database from 'better-sqlite3';
import { endpointHost, endpointUrl, type EndpointAddresses } from './endpointHost';
import { isLoopback } from './machineAddress';

// The running models MCP clients see (<mcpName>.list_models and
// <mcpName>.recommend_model), each with an OpenAI-compatible base URL.
// MCP clients may sit on the VPN or
// on another LAN, so a host's model port is handed out only on its VPN or
// agent IP — never the LAN IP, which is unreachable off that LAN.
// A host with neither (an agent behind an SSH tunnel registers 127.0.0.1)
// gets the dashboard gateway, which reaches it through the agent.

export interface RunningModelRow {
  name: string; machine: string; backend: string; endpoint: string;
  // Internal keys used by <mcpName>.recommend_model to join benchmarks + metrics;
  // harmless extras in the <mcpName>.list_models output.
  machineId: string; port: number;
}

/**
 * The dashboard origin as the client dialled it, for URLs handed back to it.
 * req.nextUrl.origin is the listen address under `next start -H 0.0.0.0`
 * (http://0.0.0.0:3030), which a client resolves to itself.
 */
export function clientOrigin(host: string | null, serverOrigin: string): string {
  return host ? `${new URL(serverOrigin).protocol}//${host}` : serverOrigin;
}

/** Base URL for a model on `port`: the host's own port over VPN/agent IP, else `${gatewayOrigin}/v1`. */
export function modelEndpoint({ vpnIp, ip }: EndpointAddresses, port: number, gatewayOrigin: string): string {
  const host = endpointHost({ vpnIp, ip });
  return isLoopback(host) ? `${gatewayOrigin}/v1` : `http://${endpointUrl(host, port)}/v1`;
}

export function listRunningModels(db: Database.Database, gatewayOrigin: string): RunningModelRow[] {
  const rows = db.prepare(`
    SELECT
      mi.model_names AS model_names,
      mi.backend AS backend,
      mi.port AS port,
      mi.machine_id AS machine_id,
      ma.name AS machine_name,
      ma.vpn_ip AS vpn_ip,
      ma.ip AS ip
    FROM model_instances mi
    JOIN machines ma ON ma.id = mi.machine_id
    WHERE mi.gone_at IS NULL
  `).all() as Array<{ model_names: string; backend: string; port: number; machine_id: string; machine_name: string; vpn_ip: string | null; ip: string }>;
  const out: RunningModelRow[] = [];
  for (const r of rows) {
    let names: string[] = [];
    try { const parsed = JSON.parse(r.model_names); if (Array.isArray(parsed)) names = parsed.filter((x): x is string => typeof x === 'string'); }
    catch { /* */ }
    const endpoint = modelEndpoint({ vpnIp: r.vpn_ip, ip: r.ip }, r.port, gatewayOrigin);
    for (const n of names) {
      out.push({ name: n, machine: r.machine_name, backend: r.backend, endpoint, machineId: r.machine_id, port: r.port });
    }
  }
  return out;
}
