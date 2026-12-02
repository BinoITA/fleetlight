import { join } from 'path';
import type { Incident, IncidentPlaybook, IncidentPortBusy, IncidentRun, ModelInstance } from '@fleetlight/shared';
import { IncidentFixRequestSchema } from '@fleetlight/shared';
import type { ProcEntry } from '../services/procTree.js';
import type { Exec } from './exec.js';
import type { IncidentConfig } from './config.js';
import { consoleOwnerUid, findConsoleLogin, findGodDaemon, listProcStarts, type ProcStart } from './sources/session.js';
import { findPm2Bin, listPm2Apps, pm2Env, type Pm2App } from './sources/pm2.js';
import { findPm2LaunchAgentLabel, listLaunchAgentLabels, readLaunchdJobs } from './sources/launchd.js';
import { listUserUnitFiles, readUserUnits, systemdUserEnv } from './sources/systemdUser.js';
import { findPortOwner, type ListPorts, type PortOwner } from './sources/portOwner.js';
import { journalTail } from './sources/logTail.js';
import { fromLaunchd, fromPm2, fromSystemd, isBindError, parseBindPort, parsePortArg, type ServiceObservation, type SupervisorKind } from './observe.js';
import { RestartHistory } from './history.js';
import { detectIncidents, isLooping, type DetectedIncident } from './detect.js';
import { buildRecipe, type IncidentTarget, type RecipeContext } from './recipes.js';
import { FixRunner } from './runner.js';
import { createVerifier } from './verify.js';
import { precheckPorts } from './precheck.js';

export interface IncidentServiceDeps {
  exec: Exec;
  fetch: typeof fetch;
  now: () => number;
  platform: NodeJS.Platform;
  uid: number;
  home: string;
  loadConfig: () => IncidentConfig;
  listInstances: () => Promise<ModelInstance[]>;
  listProcs: () => Promise<ProcEntry[]>;
  listPorts: ListPorts;
  sleep: (ms: number) => Promise<void>;
  exists: (path: string) => boolean;
  readdir: (dir: string) => string[];
  readTail: (path: string, n: number) => string[];
}

export interface IncidentState {
  incidents: Incident[];
  runs: IncidentRun[];
  fixesEnabled: string[];
  observeMode: boolean;
  lastScanAt: string | null;
  scanError?: string;
  // Services seen in the last scan per supervisor: all zeros on a host that
  // has pm2 or LaunchAgents means the scan is blind, not that all is well.
  observed: Record<SupervisorKind, number>;
}

export interface RouteResult { status: number; body: unknown }

interface ScanResult { detected: DetectedIncident[]; observations: ServiceObservation[]; ctx: RecipeContext }

// Which supervised service owns this pid: climb the parent chain until a
// service's main pid (pm2 app pid, launchd job pid, systemd MainPID).
export function resolveOwnerService(pid: number, procs: ProcEntry[], services: Array<{ key: string; pid: number | null }>): string | null {
  const parent = new Map(procs.map(p => [p.pid, p.ppid]));
  const owners = new Map<number, string>();
  for (const s of services) if (s.pid) owners.set(s.pid, s.key);
  let cur: number | undefined = pid;
  for (let hops = 0; hops < 20 && cur !== undefined && cur > 1; hops++) {
    const key = owners.get(cur);
    if (key) return key;
    cur = parent.get(cur);
  }
  return null;
}

export function createIncidentService(deps: IncidentServiceDeps) {
  const history = new RestartHistory();
  const firstSeen = new Map<string, number>();
  let cfg = deps.loadConfig();
  let lastScan: ScanResult | null = null;
  let lastScanAt: number | null = null;
  let scanError: string | undefined;
  let scanning: Promise<void> | null = null;
  // Scan generations: a fix needs a successful scan that STARTED after the request.
  let scanGen = 0;
  let okGen = 0;
  let currentFix: Promise<unknown> = Promise.resolve();

  const pm2Home = () => cfg.pm2Home ?? join(deps.home, '.pm2');
  // The PM2_HOME the guard checks is the one every pm2 command gets.
  const pm2Cfg = () => ({ pm2Home: pm2Home() });
  // A daemon whose title is set may not be listening yet: pm2 titles itself
  // before binding rpc.sock, and a `pm2` call that can't reach it starts a new
  // daemon — from our context. Require the socket and a few seconds of age.
  const DAEMON_MIN_AGE_MS = 5_000;
  const pm2Usable = (god: ProcStart | undefined): boolean =>
    !!god && deps.now() - god.startedAt >= DAEMON_MIN_AGE_MS && deps.exists(join(pm2Home(), 'rpc.sock'));
  const pm2Bin = () => findPm2Bin(cfg, deps.home, deps.exists);

  // The ONLY way this module runs `pm2 jlist`: checks for our God daemon first,
  // because a pm2 command with no daemon running spawns one — from the agent's
  // context, which is exactly the stale-session failure.
  async function listPm2IfDaemon(): Promise<Pm2App[] | null> {
    const bin = pm2Bin();
    if (!bin) return null;
    if (!pm2Usable(findGodDaemon(await listProcStarts(deps.exec, deps.platform), pm2Home()))) return null;
    return listPm2Apps(bin, pm2Cfg(), deps.exec);
  }

  async function serviceRestarts(supervisor: SupervisorKind, id: string): Promise<number | null> {
    if (supervisor === 'pm2') return (await listPm2IfDaemon())?.find(a => a.name === id)?.restarts ?? null;
    if (supervisor === 'launchd') return (await readLaunchdJobs(deps.uid, [id], deps.exec))[0]?.runs ?? null;
    return (await readUserUnits([id], deps.uid, deps.exec))[0]?.nRestarts ?? null;
  }

  const verifier = createVerifier({
    fetch: deps.fetch,
    listPm2: listPm2IfDaemon,
    serviceRestarts,
    sleep: deps.sleep,
    now: deps.now,
  });
  const runner = new FixRunner(deps.exec, spec => verifier.verify(spec), deps.now);

  async function collect(): Promise<ScanResult> {
    const now = deps.now();
    const procStarts = await listProcStarts(deps.exec, deps.platform);
    const god = findGodDaemon(procStarts, pm2Home());
    const consoleLogin = deps.platform === 'darwin' ? findConsoleLogin(procStarts) : undefined;
    const bin = pm2Bin();
    const sysEnv = systemdUserEnv(deps.uid);

    const observations: ServiceObservation[] = [];
    let launchAgentLabel = cfg.pm2LaunchAgentLabel ?? null;
    if (bin && pm2Usable(god)) {
      const apps = await listPm2Apps(bin, pm2Cfg(), deps.exec);
      if (apps) observations.push(...fromPm2(apps));
    }
    if (deps.platform === 'darwin') {
      const labels = listLaunchAgentLabels(join(deps.home, 'Library/LaunchAgents'), deps.readdir);
      const jobs = await readLaunchdJobs(deps.uid, labels, deps.exec);
      observations.push(...fromLaunchd(jobs));
      launchAgentLabel ??= findPm2LaunchAgentLabel(jobs);
    }
    if (deps.platform === 'linux') {
      const units = listUserUnitFiles(join(deps.home, '.config/systemd/user'), deps.readdir);
      observations.push(...fromSystemd(await readUserUnits(units, deps.uid, deps.exec)));
    }

    for (const o of observations) if (o.restarts != null) history.record(o.key, o.restarts, now);
    history.prune(new Set(observations.map(o => o.key)));
    const restartDeltas: Record<string, number> = {};
    for (const o of observations) restartDeltas[o.key] = history.delta(o.key);

    // Ports each service serves: its --port arg plus every detected model
    // server whose process belongs to it.
    const [instances, procs] = await Promise.all([
      deps.listInstances().catch(() => [] as ModelInstance[]),
      deps.listProcs().catch(() => [] as ProcEntry[]),
    ]);
    const servicePorts: Record<string, number[]> = {};
    const addPort = (key: string, port: number) => {
      const list = (servicePorts[key] ??= []);
      if (!list.includes(port)) list.push(port);
    };
    for (const o of observations) {
      const p = parsePortArg(o.args);
      if (p) addPort(o.key, p);
    }
    for (const inst of instances) {
      if (!inst.pid) continue;
      const key = resolveOwnerService(inst.pid, procs, observations);
      if (key) addPort(key, inst.port);
    }

    // Log tails only where a rule reads them: every pm2 app (Metal check on
    // macOS) and every looping or failed service.
    for (const o of observations) {
      if (!(o.supervisor === 'pm2' || isLooping(o, restartDeltas))) continue;
      if (o.supervisor === 'systemd') o.logTail = await journalTail(o.id, deps.exec, sysEnv);
      else if (o.logPath) o.logTail = deps.readTail(o.logPath, 40);
    }

    const portOwners: Record<number, PortOwner | null> = {};
    for (const o of observations) {
      if (!isLooping(o, restartDeltas) || !isBindError(o.logTail)) continue;
      const port = parseBindPort(o.logTail, o.args);
      if (port != null && !(port in portOwners)) portOwners[port] = await findPortOwner(port, deps.listPorts, deps.exec, deps.platform);
    }

    const ctx: RecipeContext = {
      uid: deps.uid,
      pm2Bin: bin,
      pm2Env: bin ? pm2Env(bin, pm2Cfg()) : {},
      pm2LaunchAgentLabel: launchAgentLabel,
      // A GUI session for our user exists only when we own /dev/console.
      consoleSession: deps.platform === 'darwin' && (await consoleOwnerUid(deps.exec)) === deps.uid,
      systemdEnv: sysEnv,
    };
    const detected = detectIncidents({
      now, services: observations, restartDeltas, servicePorts, portOwners,
      ...(deps.platform === 'darwin' && god ? { pm2Session: { godDaemonStart: god.startedAt, consoleLoginStart: consoleLogin?.startedAt ?? null } } : {}),
      ctx,
      fixesEnabled: new Set(cfg.fixesEnabled),
      ignore: new Set(cfg.ignore),
      firstSeen,
    });
    const keys = new Set(detected.map(d => d.incident.key));
    for (const k of keys) if (!firstSeen.has(k)) firstSeen.set(k, now);
    for (const k of [...firstSeen.keys()]) if (!keys.has(k)) firstSeen.delete(k);
    for (const d of detected) d.incident.since = new Date(firstSeen.get(d.incident.key) ?? now).toISOString();
    return { detected, observations, ctx };
  }

  async function scanNow(): Promise<void> {
    // Never between `pm2 kill` and the kickstart: a jlist there would spawn a
    // daemon in the agent's context.
    if (runner.busy) return;
    if (scanning) return scanning;
    cfg = deps.loadConfig();
    const gen = ++scanGen;
    scanning = collect()
      .then(r => { lastScan = r; lastScanAt = deps.now(); okGen = gen; scanError = undefined; })
      .catch(err => { scanError = (err as Error).message; })
      .finally(() => { scanning = null; });
    return scanning;
  }

  async function resolveZombieTarget(port: number, scan: ScanResult): Promise<{ target: IncidentTarget } | { error: string }> {
    const [instances, procs] = await Promise.all([deps.listInstances(), deps.listProcs()]);
    const inst = instances.find(i => i.port === port);
    if (!inst?.pid) return { error: `no model server found on :${port}` };
    const key = resolveOwnerService(inst.pid, procs, scan.observations);
    const obs = key ? scan.observations.find(o => o.key === key) : undefined;
    if (!obs) return { error: `the server on :${port} is not run by pm2, a LaunchAgent or a systemd user unit, so the agent will not restart it` };
    return { target: { kind: 'service', supervisor: obs.supervisor, id: obs.id, ports: [port] } };
  }

  // Never throws: Express 4 doesn't catch async handlers, and an unhandled
  // rejection would take the whole agent down.
  async function startFix(body: unknown): Promise<RouteResult> {
    try {
      return await startFixUnsafe(body);
    } catch (err) {
      return { status: 500, body: { error: `fix request failed: ${(err as Error).message}` } };
    }
  }

  async function startFixUnsafe(body: unknown): Promise<RouteResult> {
    const parsed = IncidentFixRequestSchema.safeParse(body);
    if (!parsed.success) return { status: 400, body: { error: parsed.error.message } };
    const req = parsed.data;
    if (runner.busy) return { status: 409, body: { error: 'another fix is running on this machine' } };
    // Act on a fresh detection, never on a stale click: let an in-flight scan
    // finish, then require a new one to succeed.
    if (scanning) await scanning;
    const before = scanGen;
    await scanNow();
    const scan = lastScan;
    if (!scan || okGen <= before) {
      return { status: 503, body: { error: `the agent could not rescan before acting${scanError ? `: ${scanError}` : ''}` } };
    }

    let playbook: IncidentPlaybook;
    let target: IncidentTarget;
    let offered: string[];
    const zombie = req.incidentKey.match(/^zombie:(\d{2,5})$/);
    if (zombie) {
      const resolved = await resolveZombieTarget(Number(zombie[1]), scan);
      if ('error' in resolved) return { status: 422, body: { error: resolved.error } };
      playbook = 'zombie';
      target = resolved.target;
      offered = ['restart-server'];
    } else {
      const d = scan.detected.find(x => x.incident.key === req.incidentKey);
      if (!d) return { status: 404, body: { error: 'this incident is no longer detected on the machine' } };
      playbook = d.incident.playbook as IncidentPlaybook;
      target = d.target;
      offered = d.incident.fixes.map(f => f.id);
    }
    if (!offered.includes(req.fixId)) return { status: 400, body: { error: `fix '${req.fixId}' is not offered for this incident` } };
    if (!cfg.fixesEnabled.includes(playbook)) {
      return { status: 403, body: { error: `observe mode: fixes for ${playbook} are not enabled on this agent (incidentFixes in the agent config file)` } };
    }
    const recipe = buildRecipe(target, req.fixId, scan.ctx);
    if ('error' in recipe) return { status: 400, body: { error: recipe.error } };
    if (recipe.needsPassword && !req.password) return { status: 400, body: { error: 'sudo password required', needsPassword: true } };
    const started = runner.start({
      incidentKey: req.incidentKey,
      recipe,
      ...(req.password ? { password: req.password } : {}),
      ...(req.requestedBy ? { requestedBy: req.requestedBy } : {}),
    });
    if ('error' in started) return { status: 409, body: { error: 'another fix is running on this machine' } };
    // Rescan right after the run so the page shows the result without waiting 30 s.
    currentFix = started.done.then(() => scanNow()).catch(() => { /* recorded in the run */ });
    return { status: 202, body: { runId: started.run.runId, run: started.run } };
  }

  return {
    start(): void {
      setTimeout(() => { void scanNow(); }, 2_000).unref();
      setInterval(() => { void scanNow(); }, cfg.scanIntervalMs).unref();
    },
    scanNow,
    state(): IncidentState {
      return {
        incidents: (lastScan?.detected ?? []).map(d => d.incident),
        runs: runner.list(),
        fixesEnabled: [...cfg.fixesEnabled],
        observeMode: cfg.fixesEnabled.length === 0,
        lastScanAt: lastScanAt != null ? new Date(lastScanAt).toISOString() : null,
        observed: {
          pm2: lastScan?.observations.filter(o => o.supervisor === 'pm2').length ?? 0,
          launchd: lastScan?.observations.filter(o => o.supervisor === 'launchd').length ?? 0,
          systemd: lastScan?.observations.filter(o => o.supervisor === 'systemd').length ?? 0,
        },
        ...(scanError ? { scanError } : {}),
      };
    },
    config: (): IncidentConfig => cfg,
    startFix,
    getRun: (runId: string) => runner.get(runId),
    precheck: async (ports: number[]): Promise<IncidentPortBusy[]> => precheckPorts(ports, await deps.listInstances().catch(() => []), deps.fetch),
    idle: async (): Promise<void> => { await currentFix; },
  };
}
