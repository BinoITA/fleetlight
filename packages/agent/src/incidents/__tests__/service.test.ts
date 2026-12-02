import { describe, it, expect } from 'vitest';
import type { ModelInstance } from '@fleetlight/shared';
import { createIncidentService, resolveOwnerService } from '../service.js';
import { parseIncidentConfig } from '../config.js';
import type { Exec, ExecOptions } from '../exec.js';
import type { ProcEntry } from '../../services/procTree.js';

const PM2 = '/Users/alice/node/bin/pm2';
const PS = (daemon: boolean) => [
  daemon ? '57609 Thu Jan 15 12:18:20 2026     PM2 v7.0.1: God Daemon (/Users/alice/.pm2)' : '',
  '89027 Thu Jan 15 04:15:42 2026     /System/Library/CoreServices/loginwindow.app/Contents/MacOS/loginwindow console',
].join('\n');

interface HarnessOpts {
  daemon?: boolean;
  psText?: string;
  consoleUid?: string;
  rpcSock?: boolean;
  label?: string;
  psTruncated?: () => boolean;
  procsFail?: boolean;
  restarts?: number[];
  fixes?: string[];
  hangOnStop?: boolean;
  instances?: Partial<ModelInstance>[];
  procs?: ProcEntry[];
}

function harness(o: HarnessOpts = {}) {
  const calls: string[][] = [];
  const opts: Array<ExecOptions | undefined> = [];
  let jlistCalls = 0;
  let release: () => void = () => {};
  const restarts = o.restarts ?? [10, 20];
  const exec: Exec = async (argv, eo) => {
    calls.push(argv);
    opts.push(eo);
    const out = (stdout: string, code = 0) => ({ code, stdout, stderr: '', timedOut: false, durationMs: 1 });
    if (argv[0] === 'ps' && argv.includes('pid=,lstart=,command=')) {
      return { ...out(o.psText ?? PS(o.daemon ?? true)), truncated: o.psTruncated?.() ?? false };
    }
    if (argv[0] === 'stat') return out(`${o.consoleUid ?? '501'}\n`);
    if (argv[0] === PM2 && argv[1] === 'jlist') {
      const count = restarts[Math.min(jlistCalls++, restarts.length - 1)];
      return out(JSON.stringify([{ name: 'crashy', pm_id: 0, pid: 4242, pm2_env: { status: 'online', restart_time: count, pm_err_log_path: '/logs/crashy-err.log', args: ['--port', '18555'] } }]));
    }
    if (argv[0] === 'launchctl' && argv[1] === 'print') return out('', 113);
    if (argv[0] === PM2 && argv[1] === 'stop' && o.hangOnStop) return new Promise(r => { release = () => r(out('')); });
    return out('');
  };
  let now = new Date(2026, 0, 27, 11, 0).getTime();
  const svc = createIncidentService({
    exec,
    fetch: (async () => new Response('{}')) as typeof fetch,
    now: () => now,
    platform: 'darwin',
    uid: 501,
    home: '/Users/alice',
    loadConfig: () => parseIncidentConfig(JSON.stringify({ incidentFixes: o.fixes ?? [], ...(o.label ? { pm2LaunchAgentLabel: o.label } : {}) }), {}),
    listInstances: async () => (o.instances ?? []) as ModelInstance[],
    listProcs: async () => { if (o.procsFail) throw new Error('ps timed out'); return o.procs ?? []; },
    listPorts: async () => [],
    sleep: async ms => { now += ms; },
    exists: p => p === PM2 || (o.rpcSock !== false && p === '/Users/alice/.pm2/rpc.sock'),
    readdir: () => [],
    readTail: () => ['Traceback (most recent call last): boom'],
  });
  const twoScans = async () => { await svc.scanNow(); now += 30_000; await svc.scanNow(); };
  return { svc, calls, opts, twoScans, release: () => release() };
}

const ran = (calls: string[][], verb: string) => calls.some(c => c[0] === PM2 && c[1] === verb);

describe('incident service', () => {
  it('never runs pm2 on a host without a pm2 daemon for its PM2_HOME', async () => {
    const h = harness({ daemon: false });
    await h.twoScans();
    expect(h.calls.some(c => c[0] === PM2)).toBe(false);
    expect(h.svc.state().incidents).toEqual([]);
    expect(h.svc.state().lastScanAt).not.toBeNull();
  });

  it('detects a crash loop across scans, with the port from the args', async () => {
    const h = harness();
    await h.twoScans();
    const [inc] = h.svc.state().incidents;
    expect(inc.key).toBe('crash-loop:pm2:crashy');
    expect(inc.ports).toEqual([18555]);
    expect(h.svc.state().observeMode).toBe(true);
  });

  it('observe mode: 403 and nothing runs', async () => {
    const h = harness();
    await h.twoScans();
    const r = await h.svc.startFix({ incidentKey: 'crash-loop:pm2:crashy', fixId: 'stop' });
    expect(r.status).toBe(403);
    expect(ran(h.calls, 'stop')).toBe(false);
  });

  it('enabled: 202, runs pm2 stop, verifies, run succeeds', async () => {
    const h = harness({ fixes: ['crash-loop'] });
    await h.twoScans();
    const r = await h.svc.startFix({ incidentKey: 'crash-loop:pm2:crashy', fixId: 'stop', requestedBy: '10.0.0.110' });
    expect(r.status).toBe(202);
    await h.svc.idle();
    const runId = (r.body as { runId: string }).runId;
    expect(h.svc.getRun(runId)).toMatchObject({ status: 'succeeded', requestedBy: '10.0.0.110', fixId: 'stop' });
    expect(h.calls).toContainEqual([PM2, 'stop', 'crashy']);
  });

  it('404 when the incident is no longer detected, 400 for a fix not offered', async () => {
    const h = harness({ fixes: ['crash-loop'] });
    await h.twoScans();
    expect((await h.svc.startFix({ incidentKey: 'crash-loop:pm2:other', fixId: 'stop' })).status).toBe(404);
    expect((await h.svc.startFix({ incidentKey: 'crash-loop:pm2:crashy', fixId: 'disable' })).status).toBe(400);
    expect((await h.svc.startFix({ fixId: 'stop' })).status).toBe(400);
    expect(ran(h.calls, 'stop')).toBe(false);
  });

  it('409 while another fix runs, and scans pause meanwhile', async () => {
    const h = harness({ fixes: ['crash-loop'], hangOnStop: true });
    await h.twoScans();
    expect((await h.svc.startFix({ incidentKey: 'crash-loop:pm2:crashy', fixId: 'stop' })).status).toBe(202);
    const jlistBefore = h.calls.filter(c => c[1] === 'jlist').length;
    expect((await h.svc.startFix({ incidentKey: 'crash-loop:pm2:crashy', fixId: 'stop' })).status).toBe(409);
    await h.svc.scanNow();
    expect(h.calls.filter(c => c[1] === 'jlist').length).toBe(jlistBefore);
    h.release();
    await h.svc.idle();
  });

  it('zombie: 422 for a server no supervisor owns, 202 + pm2 restart when pm2 owns it', async () => {
    const inst: Partial<ModelInstance> = { port: 18555, backend: 'mlx', pid: 5000, endpoint: 'http://127.0.0.1:18555', modelNames: ['m'], detectionMethod: 'process' };
    const orphan = harness({ fixes: ['zombie'], instances: [inst], procs: [{ pid: 5000, ppid: 1, cmdline: 'python' }] });
    await orphan.twoScans();
    expect((await orphan.svc.startFix({ incidentKey: 'zombie:18555', fixId: 'restart-server' })).status).toBe(422);

    const owned = harness({ fixes: ['zombie'], instances: [inst], procs: [{ pid: 5000, ppid: 4242, cmdline: 'python' }, { pid: 4242, ppid: 57609, cmdline: 'bash' }] });
    await owned.twoScans();
    const r = await owned.svc.startFix({ incidentKey: 'zombie:18555', fixId: 'restart-server' });
    expect(r.status).toBe(202);
    await owned.svc.idle();
    expect(owned.calls).toContainEqual([PM2, 'restart', 'crashy']);
  });

  it('resolveOwnerService climbs the parent chain', () => {
    const procs: ProcEntry[] = [{ pid: 30, ppid: 20, cmdline: 'llama-server' }, { pid: 20, ppid: 10, cmdline: 'bash run.sh' }, { pid: 10, ppid: 1, cmdline: 'pm2' }];
    expect(resolveOwnerService(30, procs, [{ key: 'pm2:x', pid: 20 }])).toBe('pm2:x');
    expect(resolveOwnerService(30, procs, [{ key: 'pm2:x', pid: 99 }])).toBeNull();
  });

  it('at the login window (/dev/console owned by root) the pm2 fleet fix is disabled', async () => {
    // pm2 daemon older than the console loginwindow → latent stale session.
    const latent = [
      '57609 Thu Jan 15 04:00:00 2026     PM2 v7.0.1: God Daemon (/Users/alice/.pm2)',
      '89027 Thu Jan 15 04:15:42 2026     /System/Library/CoreServices/loginwindow.app/Contents/MacOS/loginwindow console',
    ].join('\n');
    const loginWindow = harness({ psText: latent, consoleUid: '0', fixes: ['pm2-stale-session'], label: 'com.example.pm2-servers', restarts: [0, 0] });
    await loginWindow.twoScans();
    const [inc] = loginWindow.svc.state().incidents;
    expect(inc.key).toBe('pm2-stale-session');
    expect(inc.fixes[0]).toMatchObject({ id: 'restart-pm2-fleet', enabled: false });
    expect(inc.fixes[0].disabledReason).toMatch(/nobody is logged in/);

    const loggedIn = harness({ psText: latent, consoleUid: '501', fixes: ['pm2-stale-session'], label: 'com.example.pm2-servers', restarts: [0, 0] });
    await loggedIn.twoScans();
    expect(loggedIn.svc.state().incidents[0].fixes[0].enabled).toBe(true);
  });

  it('no pm2 call until the daemon has its RPC socket and is a few seconds old', async () => {
    const noSock = harness({ rpcSock: false });
    await noSock.twoScans();
    expect(noSock.calls.some(c => c[0] === PM2)).toBe(false);

    const young = harness({ psText: [
      '57609 Tue Jan 27 10:59:58 2026     PM2 v7.0.1: God Daemon (/Users/alice/.pm2)',
      '89027 Thu Jan 15 04:15:42 2026     /System/Library/CoreServices/loginwindow.app/Contents/MacOS/loginwindow console',
    ].join('\n') });
    await young.svc.scanNow();
    expect(young.calls.some(c => c[0] === PM2)).toBe(false);
  });

  it('every pm2 command gets the PM2_HOME the guard checked', async () => {
    const h = harness({ fixes: ['crash-loop'] });
    await h.twoScans();
    expect((await h.svc.startFix({ incidentKey: 'crash-loop:pm2:crashy', fixId: 'stop' })).status).toBe(202);
    await h.svc.idle();
    const pm2Calls = h.calls.map((c, i) => ({ c, o: h.opts[i] })).filter(x => x.c[0] === PM2);
    expect(pm2Calls.length).toBeGreaterThan(0);
    expect(pm2Calls.every(x => x.o?.env?.PM2_HOME === '/Users/alice/.pm2')).toBe(true);
  });

  it('an error while handling a fix request is a 500, not an agent crash', async () => {
    const inst: Partial<ModelInstance> = { port: 18555, backend: 'mlx', pid: 5000, endpoint: 'x', modelNames: ['m'], detectionMethod: 'process' };
    const h = harness({ fixes: ['zombie'], instances: [inst], procsFail: true });
    await h.twoScans();
    const r = await h.svc.startFix({ incidentKey: 'zombie:18555', fixId: 'restart-server' });
    expect(r.status).toBe(500);
    expect(ran(h.calls, 'restart')).toBe(false);
  });

  it('a fix needs a fresh scan: if the rescan fails, 503 and nothing runs', async () => {
    let failing = false;
    const h = harness({ fixes: ['crash-loop'], psTruncated: () => failing });
    await h.twoScans();
    failing = true;
    const r = await h.svc.startFix({ incidentKey: 'crash-loop:pm2:crashy', fixId: 'stop' });
    expect(r.status).toBe(503);
    expect(ran(h.calls, 'stop')).toBe(false);
  });

  it('reports how many services each supervisor showed, so a blind scan is visible', async () => {
    const h = harness();
    await h.twoScans();
    expect(h.svc.state().observed).toEqual({ pm2: 1, launchd: 0, systemd: 0 });
    const blind = harness({ daemon: false });
    await blind.twoScans();
    expect(blind.svc.state().observed).toEqual({ pm2: 0, launchd: 0, systemd: 0 });
  });
});

