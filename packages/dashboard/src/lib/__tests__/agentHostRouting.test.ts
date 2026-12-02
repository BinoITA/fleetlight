import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { agentBaseUrls, agentFetch, agentRequestWithFallback, getAgentBaseUrl, getAgentEndpoint } from '../agents';
import { findInstanceAt, findInstanceForModel, preferredAgentHost, type InstanceRow } from '../modelRouter';
import { deriveAgentToken } from '../auth/agentToken';
import { stubAuthEnv, TEST_FLEET_SECRET } from './authTestEnv';

// Guard: an agent behind an SSH tunnel registers 127.0.0.1 and is reached on
// the dashboard host's loopback forward port. Dashboard → agent traffic uses
// the VPN or agent IP; the LAN address is only a last fallback, and the model
// router never uses it (on a cloud VM it is a private address nothing else
// reaches).

// getDb() opens fleetlight.db in the cwd and starts the schedulers (cleanup
// included); these helpers only need its tables, so they get an in-memory DB.
// The mock must not load the real db.ts, which would open that file.
const held = vi.hoisted(() => ({ db: null as Database.Database | null }));
vi.mock('../db', () => ({
  getDb: () => {
    if (!held.db) throw new Error('test DB not seeded');
    return held.db;
  },
}));

const PRIVATE_LAN = /10\.0\.0\.64/;

beforeAll(async () => {
  const { initSchema } = await vi.importActual<typeof import('../db')>('../db');
  const db = held.db = new Database(':memory:');
  initSchema(db);
  const machine = db.prepare('INSERT INTO machines (id, name, ip, vpn_ip, lan_ip, port) VALUES (?, ?, ?, ?, ?, ?)');
  machine.run('gpu-box-2', 'GPU Box 2', '127.0.0.1', '127.0.0.1', null, 3101);
  machine.run('gpu-box-3', 'GPU Box 3', '127.0.0.1', '127.0.0.1', '10.0.0.64', 3102);
  machine.run('mac-studio', 'Mac Studio', '127.0.0.1', '10.0.0.2', '10.0.0.156', 3001);
  db.prepare(`
    INSERT INTO model_instances (machine_id, port, backend, endpoint, model_names, first_seen, last_seen)
    VALUES (?, ?, 'llamacpp', ?, ?, '2026-01-30T08:00:00Z', '2026-01-30T09:00:00Z')
  `).run('gpu-box-3', 8072, 'http://127.0.0.1:8072', '["llama-3.3-70b"]');
});

beforeEach(() => stubAuthEnv());
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('modelRouter (the /v1 gateway, benchmarks)', () => {
  it('preferredAgentHost keeps the tunnel’s loopback', () => {
    const row = {
      machineId: 'gpu-box-3', machineName: 'GPU Box 3',
      machineIp: '127.0.0.1', machineVpnIp: '127.0.0.1',
      agentPort: 3102, port: 8072, backend: 'llamacpp', modelNames: ['llama-3.3-70b'],
      lastSeen: '2026-01-30T09:00:00Z', firstSeen: '2026-01-30T08:00:00Z',
    };
    expect(preferredAgentHost(row as InstanceRow)).toBe('127.0.0.1');
    expect(preferredAgentHost({ ...row, machineVpnIp: undefined } as InstanceRow)).toBe('127.0.0.1');
  });

  it('resolves a tunnelled model to the agent behind the tunnel, never its private LAN address', () => {
    const inst = findInstanceForModel('llama-3.3-70b');
    expect(inst).not.toBeNull();
    expect(preferredAgentHost(inst!)).toBe('127.0.0.1');
    expect(inst!.agentPort).toBe(3102);
    expect(JSON.stringify(inst)).not.toMatch(PRIVATE_LAN);
    expect(JSON.stringify(findInstanceAt('gpu-box-3', 8072))).not.toMatch(PRIVATE_LAN);
  });
});

describe('agents (proxies, incident fixes)', () => {
  it('getAgentEndpoint / getAgentBaseUrl use the VPN or agent IP, never the LAN address', () => {
    expect(getAgentEndpoint('gpu-box-2')).toEqual({ ip: '127.0.0.1', lanIp: '127.0.0.1', vpnIp: '127.0.0.1', port: 3101 });
    expect(getAgentBaseUrl('gpu-box-2')).toBe('http://127.0.0.1:3101');
    expect(getAgentBaseUrl('gpu-box-3')).toBe('http://127.0.0.1:3102');
    expect(getAgentBaseUrl('mac-studio')).toBe('http://10.0.0.2:3001');
  });

  it('agentBaseUrls puts the LAN address last and drops duplicates', () => {
    expect(agentBaseUrls({ ip: '127.0.0.1', vpn_ip: '127.0.0.1', lan_ip: null, port: 3101 })).toEqual(['http://127.0.0.1:3101']);
    expect(agentBaseUrls({ ip: '127.0.0.1', vpn_ip: '127.0.0.1', lan_ip: '10.0.0.64', port: 3102 }))
      .toEqual(['http://127.0.0.1:3102', 'http://10.0.0.64:3102']);
  });

  it('agentRequestWithFallback walks those addresses in order and reports the agent unreachable', async () => {
    const tried: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => { tried.push(url); throw new TypeError('fetch failed'); }));
    for (const id of ['gpu-box-2', 'gpu-box-3']) {
      const r = await agentRequestWithFallback(id, '/api/incidents/precheck', { method: 'GET', timeoutMs: 1_000 });
      expect(r).toEqual({ ok: false, status: 502, data: { error: 'Agent unreachable' } });
    }
    expect(tried).toEqual([
      'http://127.0.0.1:3101/api/incidents/precheck',
      'http://127.0.0.1:3102/api/incidents/precheck',
      'http://10.0.0.64:3102/api/incidents/precheck',
    ]);
  });

  it('agentFetch sends the X-Agent-Token derived for that machine id, on every address', async () => {
    const seen: Array<{ url: string; token: string | null }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      seen.push({ url, token: new Headers(init?.headers).get('x-agent-token') });
      throw new TypeError('fetch failed');
    }));
    await agentFetch('mac-studio', '/api/processes').catch(() => null);
    await agentRequestWithFallback('gpu-box-3', '/api/incidents/precheck', { method: 'GET', timeoutMs: 1_000 });
    expect(seen).toEqual([
      { url: 'http://10.0.0.2:3001/api/processes', token: deriveAgentToken('mac-studio', TEST_FLEET_SECRET) },
      { url: 'http://127.0.0.1:3102/api/incidents/precheck', token: deriveAgentToken('gpu-box-3', TEST_FLEET_SECRET) },
      { url: 'http://10.0.0.64:3102/api/incidents/precheck', token: deriveAgentToken('gpu-box-3', TEST_FLEET_SECRET) },
    ]);
  });

  it('agentFetch answers 404 for an unknown machine without calling out', async () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    const res = await agentFetch('no-such-box', '/api/processes');
    expect(res.status).toBe(404);
    expect(f).not.toHaveBeenCalled();
  });

  it('agentFetch refuses a path that does not start with a single "/"', async () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    // "@host" would turn the agent address into userinfo and dial another host.
    for (const bad of ['@203.0.113.66/api/processes', '//203.0.113.66/api/processes', 'api/processes', '/\\203.0.113.66/x', '']) {
      await expect(agentFetch('mac-studio', bad), JSON.stringify(bad)).rejects.toThrow(/path/);
    }
    expect(f).not.toHaveBeenCalled();
  });
});
