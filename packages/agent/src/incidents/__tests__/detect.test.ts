import { describe, it, expect } from 'vitest';
import { detectIncidents, type DetectInput } from '../detect.js';
import { fromPm2, fromSystemd, type ServiceObservation } from '../observe.js';
import type { RecipeContext } from '../recipes.js';

const ctx: RecipeContext = {
  uid: 501, pm2Bin: '/Users/alice/node/bin/pm2', pm2Env: {}, pm2LaunchAgentLabel: 'com.example.pm2-servers',
  consoleSession: true, systemdEnv: {},
};
const local = (y: number, mo: number, d: number, h: number, mi: number, s = 0) => new Date(y, mo - 1, d, h, mi, s).getTime();
const METAL = '2026-01-15 09:56:04: Unable to reach MTLCompilerService. … error 141 - Reentrancy avoided';
const BIND = "2026-01-26 16:09:33: ERROR:    [Errno 48] error while attempting to bind on address ('0.0.0.0', 8090): [errno 48] address already in use";

const pm2 = (id: string, over: Partial<ServiceObservation> = {}): ServiceObservation => ({
  supervisor: 'pm2', id, key: `pm2:${id}`, pid: 100, restarts: 0, status: 'online', failed: false,
  deadEnabled: false, watch: true, args: [], logTail: [], ...over,
});
const input = (over: Partial<DetectInput>): DetectInput => ({
  now: local(2026, 1, 27, 11, 0), services: [], restartDeltas: {}, servicePorts: {}, portOwners: {},
  ctx, fixesEnabled: new Set(), ignore: new Set(), firstSeen: new Map(), ...over,
});
const keys = (r: ReturnType<typeof detectIncidents>) => r.map(d => d.incident.key);

describe('pm2 stale session', () => {
  it('Metal errors after a re-login → one critical fleet incident, no per-app crash loops', () => {
    const r = detectIncidents(input({
      now: local(2026, 1, 15, 10, 0),
      services: [pm2('nomic-embed', { logTail: [METAL], status: 'stopped' }), pm2('phi-3.5-mini', { logTail: [METAL] })],
      restartDeltas: { 'pm2:nomic-embed': 10, 'pm2:phi-3.5-mini': 10 },
      servicePorts: { 'pm2:nomic-embed': [8082], 'pm2:phi-3.5-mini': [8081] },
      pm2Session: { godDaemonStart: local(2026, 1, 2, 11, 10), consoleLoginStart: local(2026, 1, 15, 9, 55) },
    }));
    expect(keys(r)).toEqual(['pm2-stale-session']);
    expect(r[0].incident.severity).toBe('critical');
    expect(r[0].target).toEqual({ kind: 'pm2-fleet', apps: ['nomic-embed', 'phi-3.5-mini'], ports: [8081, 8082] });
    expect(r[0].incident.fixes.map(f => f.id)).toEqual(['restart-pm2-fleet']);
  });

  it('daemon older than the login but nothing failing yet → warn', () => {
    const r = detectIncidents(input({
      services: [pm2('a')],
      pm2Session: { godDaemonStart: local(2026, 1, 15, 4, 0), consoleLoginStart: local(2026, 1, 15, 4, 15, 42) },
    }));
    expect(r.map(d => d.incident.severity)).toEqual(['warn']);
  });

  it('mac-studio (daemon 12:18 after login 04:15, old Metal lines) → nothing', () => {
    const r = detectIncidents(input({
      services: [pm2('phi-3.5-mini', { logTail: [METAL] })],
      pm2Session: { godDaemonStart: local(2026, 1, 15, 12, 18, 20), consoleLoginStart: local(2026, 1, 15, 4, 15, 42) },
    }));
    expect(r).toEqual([]);
  });
});

describe('crash loops and taken ports', () => {
  it('a model server looping on a port held by a file server → port-taken, stop only', () => {
    const r = detectIncidents(input({
      services: [pm2('llama-3.1-8b', { pid: 62000, restarts: 230, logTail: [BIND], args: ['-m', 'mlx_lm.server', '--port', '8090'] })],
      restartDeltas: { 'pm2:llama-3.1-8b': 40 },
      servicePorts: { 'pm2:llama-3.1-8b': [8090] },
      portOwners: { 8090: { pid: 12756, command: '/Applications/Xcode.app/.../Python -m http.server 8090 --bind 0.0.0.0', user: 'alice', startedAt: '2026-01-26T13:49:12.000Z', cwd: '/Users/alice/scratch-server' } },
    }));
    expect(keys(r)).toEqual(['port-taken:pm2:llama-3.1-8b']);
    const inc = r[0].incident;
    expect(inc.title).toBe("llama-3.1-8b can't start: port 8090 is held by Python -m http.server 8090 --bind 0.0.0.0 (pid 12756)");
    expect(inc.evidence).toContainEqual({ label: 'holder folder', value: '/Users/alice/scratch-server' });
    expect(inc.fixes.map(f => f.id)).toEqual(['stop']);
    expect(inc.ports).toEqual([8090]);
  });

  it('a loop without a bind error is a crash loop', () => {
    const r = detectIncidents(input({ services: [pm2('x', { logTail: ['Traceback: boom'] })], restartDeltas: { 'pm2:x': 7 } }));
    expect(keys(r)).toEqual(['crash-loop:pm2:x']);
    expect(r[0].incident.title).toBe('x keeps restarting (7 restarts in 10 min)');
  });

  it('a bind error whose port the service itself holds is just a crash loop', () => {
    const r = detectIncidents(input({
      services: [pm2('x', { pid: 5, logTail: [BIND] })], restartDeltas: { 'pm2:x': 6 },
      portOwners: { 8090: { pid: 5, command: 'python' } },
    }));
    expect(keys(r)).toEqual(['crash-loop:pm2:x']);
  });

  it('pm2 errored counts even without recent restarts', () => {
    const r = detectIncidents(input({ services: [pm2('x', { failed: true, status: 'errored' })] }));
    expect(r[0].incident.title).toBe('x has stopped after failing');
  });

  it('a busy but healthy server is not an incident', () => {
    expect(detectIncidents(input({ services: [pm2('nomic-embed', { restarts: 3 })], restartDeltas: { 'pm2:nomic-embed': 0 } }))).toEqual([]);
  });

  it('a service stopped on purpose is not a crash loop, even with restarts in the window', () => {
    // pm2 "stopped" right after the Stop fix (seen end to end), systemd unit stopped by hand.
    const [porty] = fromPm2([{ name: 'porty', pmId: 1, pid: null, status: 'stopped', restarts: 145, args: [] }]);
    const [unit] = fromSystemd([{ id: 'a.service', activeState: 'inactive', subState: 'dead', nRestarts: 12, unitFileState: 'disabled', restart: 'always', mainPid: null, result: 'success', execMainStatus: 1, stateChangeAt: null }]);
    expect(detectIncidents(input({ services: [porty, unit], restartDeltas: { [porty.key]: 20, [unit.key]: 12 } }))).toEqual([]);
  });

  it('launchd interval jobs are never crash loops', () => {
    const job: ServiceObservation = { ...pm2('com.google.keystone.agent'), supervisor: 'launchd', key: 'launchd:com.google.keystone.agent', watch: false };
    expect(detectIncidents(input({ services: [job], restartDeltas: { [job.key]: 30 } }))).toEqual([]);
  });

  it('the ignore list wins', () => {
    expect(detectIncidents(input({ services: [pm2('x')], restartDeltas: { 'pm2:x': 9 }, ignore: new Set(['x']) }))).toEqual([]);
  });
});

describe('dead but enabled', () => {
  it('gpu-box-1: two stopped-but-enabled units → info incidents with disable only', () => {
    const unit = (id: string, over: Partial<ServiceObservation> = {}): ServiceObservation => ({
      supervisor: 'systemd', id, key: `systemd:${id}`, pid: null, restarts: 0, status: 'inactive/dead', failed: false,
      deadEnabled: true, watch: true, args: [], logTail: [], ...over,
    });
    const r = detectIncidents(input({
      services: [unit('vllm-mistral.service'), unit('invoice-extractor.service', { lastExit: '9' }), unit('llama-server.service', { deadEnabled: false, status: 'active/running' })],
    }));
    expect(keys(r)).toEqual(['dead-enabled:systemd:vllm-mistral.service', 'dead-enabled:systemd:invoice-extractor.service']);
    expect(r.every(d => d.incident.severity === 'info')).toBe(true);
    expect(r[0].incident.fixes.map(f => f.id)).toEqual(['disable']);
  });
});

describe('fix flags and since', () => {
  it('fixes follow the enabled playbooks', () => {
    const svc = [pm2('x')];
    const off = detectIncidents(input({ services: svc, restartDeltas: { 'pm2:x': 5 } }));
    expect(off[0].incident.fixes.every(f => !f.enabled)).toBe(true);
    const on = detectIncidents(input({ services: svc, restartDeltas: { 'pm2:x': 5 }, fixesEnabled: new Set(['crash-loop']) }));
    expect(on[0].incident.fixes.every(f => f.enabled)).toBe(true);
  });

  it('since is the first sighting', () => {
    const first = local(2026, 1, 27, 10, 30);
    const r = detectIncidents(input({ services: [pm2('x')], restartDeltas: { 'pm2:x': 5 }, firstSeen: new Map([['crash-loop:pm2:x', first]]) }));
    expect(r[0].incident.since).toBe(new Date(first).toISOString());
  });
});
