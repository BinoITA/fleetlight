import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { proxyGet } from '@/lib/agents';
import { listGateways } from '@/lib/litellm/probe';
import { parseBaseUrl } from '@/lib/litellm/correlate';
import type { DockerContainer, DockerListResult } from '@fleetlight/shared';

export const dynamic = 'force-dynamic';

export interface DiscoveredGateway {
  machineId: string;
  machineName: string;
  container: string;
  image: string;
  port: number;
  baseUrl: string;
  site: string;
}

// Docker "Ports" field → host-published ports (see agent parseDockerPorts).
function hostPorts(ports: string[]): number[] {
  const out = new Set<number>();
  for (const raw of ports) for (const piece of raw.split(',')) {
    const m = piece.match(/(?:[\d.]+|:):(\d+)->\d+\/tcp/) || piece.match(/^\s*(\d+)->\d+\/tcp/);
    if (m) out.add(parseInt(m[1], 10));
  }
  return [...out];
}

// Look for running LiteLLM containers on every machine with a fresh heartbeat
// and return the ones not registered yet — the "we found LiteLLM on mac-studio:4000,
// add a key" banner on the LiteLLM page.
export async function GET() {
  const db = getDb();
  const machines = db.prepare(`
    SELECT id, name, ip, vpn_ip, site FROM machines
    WHERE last_heartbeat_at IS NOT NULL AND last_heartbeat_at > datetime('now', '-2 minutes')
  `).all() as { id: string; name: string; ip: string; vpn_ip: string | null; site: string | null }[];

  const registered = new Set<string>();
  for (const g of listGateways()) {
    const p = parseBaseUrl(g.baseUrl);
    if (p) registered.add(`${p.host}:${p.port}`);
    if (g.machineId) {
      const m = machines.find(mm => mm.id === g.machineId);
      if (m && p) { registered.add(`${m.ip}:${p.port}`); if (m.vpn_ip) registered.add(`${m.vpn_ip}:${p.port}`); }
    }
  }

  const found: DiscoveredGateway[] = [];
  await Promise.all(machines.map(async m => {
    const r = await proxyGet(m.id, '/api/docker/containers', 6_000);
    if (!r.ok) return;
    const list = r.data as DockerListResult<DockerContainer>;
    for (const c of list?.items ?? []) {
      if (c.status !== 'running' || !/litellm/i.test(c.image) || /postgres|redis/i.test(c.image)) continue;
      for (const port of hostPorts(c.ports)) {
        const host = m.vpn_ip || m.ip;
        if (registered.has(`${m.ip}:${port}`) || (m.vpn_ip && registered.has(`${m.vpn_ip}:${port}`))) continue;
        found.push({
          machineId: m.id, machineName: m.name, container: c.name, image: c.image, port,
          baseUrl: `http://${host}:${port}`,
          site: m.site ?? '',
        });
      }
    }
  }));
  return NextResponse.json(found);
}
