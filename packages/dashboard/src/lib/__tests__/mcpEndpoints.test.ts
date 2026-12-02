import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db';
import { clientOrigin, listRunningModels, modelEndpoint } from '../mcpEndpoints';

const GATEWAY = 'http://10.0.0.2:3030';

// A synthetic fleet as the mac-studio dashboard holds it. gpu-box-2 and
// gpu-box-3 sit behind SSH tunnels and register 127.0.0.1; gpu-box-3 also
// reports a LAN address on its own private network.
describe('listRunningModels', () => {
  const seeded = () => {
    const db = new Database(':memory:');
    initSchema(db);
    const machine = db.prepare('INSERT INTO machines (id, name, ip, vpn_ip, lan_ip, site, port) VALUES (?, ?, ?, ?, ?, ?, ?)');
    machine.run('gpu-box-2', 'GPU Box 2', '127.0.0.1', '127.0.0.1', null, 'cloud', 3101);
    machine.run('gpu-box-3', 'GPU Box 3', '127.0.0.1', '127.0.0.1', '10.0.0.64', 'cloud', 3102);
    machine.run('mac-studio', 'Mac Studio', '127.0.0.1', '10.0.0.2', '10.0.0.156', null, 3001);
    machine.run('edge-node', 'Edge Node', '10.0.0.116', '10.0.0.3', '10.0.0.116', null, 3001);
    machine.run('gpu-box-1', 'GPU Box 1', '10.0.0.4', '10.0.0.4', '10.0.0.102', null, 3001);
    const instance = db.prepare(`
      INSERT INTO model_instances (machine_id, port, backend, endpoint, model_names, first_seen, last_seen, gone_at)
      VALUES (?, ?, 'llamacpp', ?, ?, '2026-01-30T08:00:00Z', '2026-01-30T09:00:00Z', ?)
    `);
    instance.run('gpu-box-2', 8072, 'http://127.0.0.1:8072', '["llama-3.3-70b"]', null);
    instance.run('gpu-box-3', 8091, 'http://127.0.0.1:8091', '["mistral-7b"]', null);
    instance.run('mac-studio', 8082, 'http://127.0.0.1:8082', '["phi-3.5-mini"]', null);
    instance.run('edge-node', 8096, 'http://10.0.0.116:8096', '["gemma-2-27b","gemma-2-27b:q8"]', null);
    instance.run('gpu-box-1', 8096, 'http://10.0.0.4:8096', '["gemma-2-27b-gpu"]', null);
    instance.run('gpu-box-1', 8000, 'http://10.0.0.4:8000', '["llama-3.1-8b"]', '2026-01-30T09:30:00Z');
    return db;
  };
  const endpointOf = (rows: ReturnType<typeof listRunningModels>, name: string) => rows.find(r => r.name === name)?.endpoint;

  it('sends the tunnelled models to the gateway', () => {
    const rows = listRunningModels(seeded(), GATEWAY);
    expect(endpointOf(rows, 'llama-3.3-70b')).toBe('http://10.0.0.2:3030/v1');
    // Not gpu-box-3's private LAN address 10.0.0.64 either: clients can't reach it.
    expect(endpointOf(rows, 'mistral-7b')).toBe('http://10.0.0.2:3030/v1');
  });

  it('dials mac-studio on its VPN IP, since its agent registers loopback', () => {
    expect(endpointOf(listRunningModels(seeded(), GATEWAY), 'phi-3.5-mini')).toBe('http://10.0.0.2:8082/v1');
  });

  it('dials edge-node on its VPN IP, not its LAN IP', () => {
    expect(endpointOf(listRunningModels(seeded(), GATEWAY), 'gemma-2-27b')).toBe('http://10.0.0.3:8096/v1');
  });

  it('dials gpu-box-1 on the address it registered', () => {
    expect(endpointOf(listRunningModels(seeded(), GATEWAY), 'gemma-2-27b-gpu')).toBe('http://10.0.0.4:8096/v1');
  });

  it('never hands out a LAN-only address', () => {
    const text = JSON.stringify(listRunningModels(seeded(), GATEWAY));
    expect(text).not.toContain('10.0.0.64');
    expect(text).not.toContain('10.0.0.156');
  });

  it('lists one row per served name and skips gone instances', () => {
    const rows = listRunningModels(seeded(), GATEWAY);
    expect(rows.map(r => r.name).sort()).toEqual(['gemma-2-27b', 'gemma-2-27b-gpu', 'gemma-2-27b:q8', 'llama-3.3-70b', 'mistral-7b', 'phi-3.5-mini']);
    expect(rows.find(r => r.name === 'gemma-2-27b:q8')).toEqual(expect.objectContaining({
      machine: 'Edge Node', backend: 'llamacpp', machineId: 'edge-node', port: 8096,
    }));
  });
});

describe('clientOrigin', () => {
  it('uses the host the client dialled, not the listen address', () => {
    // `next start -H 0.0.0.0` gives req.nextUrl.origin = http://0.0.0.0:3030.
    expect(clientOrigin('10.0.0.2:3030', 'http://0.0.0.0:3030')).toBe('http://10.0.0.2:3030');
    expect(clientOrigin('10.0.0.156:3030', 'http://0.0.0.0:3030')).toBe('http://10.0.0.156:3030');
  });

  it('falls back to the server origin without a Host header', () => {
    expect(clientOrigin(null, 'http://0.0.0.0:3030')).toBe('http://0.0.0.0:3030');
    expect(clientOrigin('', 'http://localhost:3030')).toBe('http://localhost:3030');
  });
});

describe('modelEndpoint', () => {
  it('ignores the LAN IP even when it is the only real address', () => {
    expect(modelEndpoint({ vpnIp: '127.0.0.1', ip: '127.0.0.1', lanIp: '10.0.0.64' }, 8072, GATEWAY))
      .toBe('http://10.0.0.2:3030/v1');
  });

  it('brackets an IPv6 host', () => {
    expect(modelEndpoint({ vpnIp: 'fd00::134', ip: '::1' }, 8082, GATEWAY)).toBe('http://[fd00::134]:8082/v1');
  });
});
