import { describe, it, expect } from 'vitest';
import { correlateNetworkServices, type NetworkScanInputs } from '../networkScan.js';
import type { ProcEntry } from '../procTree.js';

const EMPTY: NetworkScanInputs = { ports: [], procs: [], containers: [], services: [] };

function inputs(partial: Partial<NetworkScanInputs>): NetworkScanInputs {
  return { ...EMPTY, ...partial };
}

const container = (name: string, ports: string[], status = 'running' as const) => ({
  id: 'abc123', name, image: `${name}:latest`, status, statusText: 'Up 2 days', ports, createdAt: '2026-01-01',
});

describe('correlateNetworkServices', () => {
  it('groups multiple listeners of one pid into one row, merging ports and addresses', () => {
    const rows = correlateNetworkServices(inputs({
      ports: [
        { port: 3030, protocol: 'tcp', address: '*', pid: 100, processName: 'node' },
        { port: 3030, protocol: 'tcp', address: '::1', pid: 100, processName: 'node' },
        { port: 3031, protocol: 'tcp', address: '127.0.0.1', pid: 100, processName: 'node' },
      ],
      procs: [{ pid: 100, ppid: 1, cmdline: 'node server.js' }],
    }));
    expect(rows).toHaveLength(1);
    expect(rows[0].ports).toEqual([3030, 3031]);
    expect(rows[0].addresses).toEqual(expect.arrayContaining(['*', '::1', '127.0.0.1']));
    expect(rows[0].pid).toBe(100);
  });

  it('excludes UDP listeners', () => {
    const rows = correlateNetworkServices(inputs({
      ports: [{ port: 5353, protocol: 'udp', address: '*', pid: 200, processName: 'mDNSResponder' }],
      procs: [{ pid: 200, ppid: 1, cmdline: 'mDNSResponder' }],
    }));
    expect(rows).toHaveLength(0);
  });

  it('maps listeners on a running container published port to a docker row (no pid, no duplicate)', () => {
    const rows = correlateNetworkServices(inputs({
      ports: [
        { port: 3001, protocol: 'tcp', address: '0.0.0.0', pid: 900, processName: 'com.docker.backend' },
        { port: 3001, protocol: 'tcp', address: '::', pid: 900, processName: 'com.docker.backend' },
      ],
      procs: [{ pid: 900, ppid: 1, cmdline: '/Applications/Docker.app/.../com.docker.backend' }],
      containers: [container('support-bot', ['0.0.0.0:3001->3001/tcp', ':::3001->3001/tcp'])],
    }));
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe('support-bot');
    expect(rows[0].unit).toBe('support-bot');
    expect(rows[0].supervisor).toBe('docker');
    expect(rows[0].pid).toBeUndefined();
    expect(rows[0].ports).toEqual([3001]);
  });

  it('does not map ports of non-running containers', () => {
    const rows = correlateNetworkServices(inputs({
      ports: [{ port: 8080, protocol: 'tcp', address: '*', pid: 300, processName: 'python' }],
      procs: [{ pid: 300, ppid: 1, cmdline: 'python -m http.server 8080' }],
      containers: [container('stopped-app', ['0.0.0.0:8080->80/tcp'], 'exited' as never)],
    }));
    expect(rows).toHaveLength(1);
    expect(rows[0].supervisor).not.toBe('docker');
    expect(rows[0].pid).toBe(300);
  });

  it('keeps pid-less listeners as unknown rows instead of dropping them', () => {
    const rows = correlateNetworkServices(inputs({
      ports: [{ port: 445, protocol: 'tcp', address: '*' }],
    }));
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe('unknown (:445)');
    expect(rows[0].pid).toBeUndefined();
    expect(rows[0].supervisor).toBeUndefined();
  });

  it('derives exposure: loopback-only vs wildcard vs mixed', () => {
    const rows = correlateNetworkServices(inputs({
      ports: [
        { port: 6379, protocol: 'tcp', address: '127.0.0.1', pid: 400, processName: 'redis' },
        { port: 8000, protocol: 'tcp', address: '0.0.0.0', pid: 401, processName: 'vllm' },
        { port: 9000, protocol: 'tcp', address: '127.0.0.1', pid: 402, processName: 'minio' },
        { port: 9000, protocol: 'tcp', address: '*', pid: 402, processName: 'minio' },
      ],
      procs: [
        { pid: 400, ppid: 1, cmdline: 'redis-server 127.0.0.1:6379' },
        { pid: 401, ppid: 1, cmdline: 'python -m vllm.entrypoints.openai.api_server' },
        { pid: 402, ppid: 1, cmdline: 'minio server /data' },
      ],
    }));
    const byPort = (p: number) => rows.find(r => r.ports.includes(p))!;
    expect(byPort(6379).exposure).toBe('loopback');
    expect(byPort(8000).exposure).toBe('network');
    expect(byPort(9000).exposure).toBe('network');
  });

  it('prefers the supervising unit name over the process name', () => {
    const rows = correlateNetworkServices(inputs({
      ports: [{ port: 3030, protocol: 'tcp', address: '*', pid: 500, processName: 'node' }],
      procs: [{ pid: 500, ppid: 1, cmdline: 'node server.js' }],
      services: [{ name: 'dev.fleetlight.dashboard', status: 'active', pid: 500, scope: 'user' }],
    }));
    expect(rows[0].name).toBe('dev.fleetlight.dashboard');
    expect(rows[0].unit).toBe('dev.fleetlight.dashboard');
    expect(rows[0].processName).toBe('node');
  });

  it('classifies supervisor via the parent chain (pm2 God Daemon)', () => {
    const procs: ProcEntry[] = [
      { pid: 50, ppid: 1, cmdline: 'PM2 v5.3.0: God Daemon (/Users/x/.pm2)' },
      { pid: 600, ppid: 50, cmdline: 'node /srv/llama-swap.js' },
    ];
    const rows = correlateNetworkServices(inputs({
      ports: [{ port: 8000, protocol: 'tcp', address: '*', pid: 600, processName: 'node' }],
      procs,
    }));
    expect(rows[0].supervisor).toBe('pm2');
  });

  it('redacts secrets and truncates cmdline to 200 chars', () => {
    const longTail = 'x'.repeat(300);
    const rows = correlateNetworkServices(inputs({
      ports: [{ port: 8000, protocol: 'tcp', address: '*', pid: 700, processName: 'python' }],
      procs: [{ pid: 700, ppid: 1, cmdline: `python serve.py --api-key sk-secret123 --extra ${longTail}` }],
    }));
    expect(rows[0].cmdline).toContain('[REDACTED]');
    expect(rows[0].cmdline).not.toContain('sk-secret123');
    expect(rows[0].cmdline!.length).toBeLessThanOrEqual(200);
  });

  it('sorts rows by lowest port', () => {
    const rows = correlateNetworkServices(inputs({
      ports: [
        { port: 9090, protocol: 'tcp', address: '*', pid: 801, processName: 'b' },
        { port: 80, protocol: 'tcp', address: '*', pid: 800, processName: 'a' },
      ],
      procs: [
        { pid: 800, ppid: 1, cmdline: 'a' },
        { pid: 801, ppid: 1, cmdline: 'b' },
      ],
    }));
    expect(rows.map(r => r.ports[0])).toEqual([80, 9090]);
  });
});
