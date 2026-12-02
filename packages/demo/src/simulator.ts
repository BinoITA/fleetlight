import { isVisionModelName } from '@fleetlight/shared';
import type { AgentMetricsPush, AgentRegistration, Incident, ModelInstance } from '@fleetlight/shared';
import { FLEET, type FleetMachine } from './fleet.js';
import { AGENT_TOKEN_HEADER, deriveAgentToken } from './agentToken.js';
import { startFakeAgent, type FakeAgent } from './fakeAgent.js';

// One simulated machine (MachineSim): metrics that follow smooth, bounded
// random walks, and the registration and push payloads a real agent sends.
// startSimulator() runs the fake agents against a dashboard: it registers
// them, pushes every 5 s and stops the agents with offlineAfterMs (old-box,
// and edge-1 in a larger fleet) after 30 s; the dashboard shows them offline
// about 30 s later, at about 60 s.
//
// The pushes are staggered, as real agents started at different times are:
// at start-up a few machines register and push at a time (START_CONCURRENCY),
// then each machine pushes at its own offset within the interval
// (pushOffsets), so 40 machines post one at a time, 125 ms apart, instead of
// 40 at once every 5 s. Each push is a few KB; the dashboard's front server
// holds every request body in flight against a 64 MB budget and answers 503
// past it (packages/dashboard/bodyCaps.mjs).

export type PushMetrics = AgentMetricsPush['metrics'];
type PushModel = AgentMetricsPush['models'][number];

/** mulberry32: a small seeded generator, so tests and runs are repeatable. */
export function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round = (v: number, digits: number) => Math.round(v * 10 ** digits) / 10 ** digits;

interface WalkSpec { pull: number; jitter: number; maxStep: number; min: number; max: number }

/**
 * One step of a mean-reverting random walk: pulled towards `target`, nudged
 * by noise (u in [0, 1)), never moving more than maxStep, always in [min, max].
 */
export function walk(x: number, target: number, s: WalkSpec, u: number): number {
  const step = clamp(s.pull * (target - x) + (2 * u - 1) * s.jitter, -s.maxStep, s.maxStep);
  return clamp(x + step, s.min, s.max);
}

const iso = (ms: number) => new Date(ms).toISOString();

export interface SimOptions {
  rng?: () => number;
  now?: () => number;
}

interface WalkState { load: number; cpu: number; ram: number; gpu: number; gpuMem: number; netIn: number; netOut: number; disk: number }

export interface ProcessRow { pid: number; name: string; command: string; user: string; cpuPercent: number; ramMb: number }
export interface ProcessSnapshot {
  topByCpu: ProcessRow[];
  topByRam: ProcessRow[];
  topByGpu: Array<{ pid: number; name: string; gpuMemMb: number }> | null;
  collectedAt: string;
}

export class MachineSim {
  readonly machine: FleetMachine;
  private readonly rng: () => number;
  private readonly now: () => number;
  private readonly startedAt: number;
  private readonly s: WalkState;
  private latest: PushMetrics | null = null;

  constructor(machine: FleetMachine, opts: SimOptions = {}) {
    this.machine = machine;
    this.rng = opts.rng ?? Math.random;
    this.now = opts.now ?? Date.now;
    this.startedAt = this.now();
    const p = machine.profile;
    this.s = {
      load: 0,
      cpu: p.cpu.idle,
      ram: p.ramGb.idle,
      gpu: p.gpu?.util.idle ?? 0,
      gpuMem: p.gpu?.memUsedGb ?? 0,
      netIn: p.netBytes.inIdle,
      netOut: p.netBytes.outIdle,
      disk: p.diskGb.used,
    };
  }

  /**
   * Advances the walks by one push interval. `load` (0..1) is how busy the
   * gateway kept this machine's model servers since the last tick; the
   * metrics ease towards their busy levels as it rises.
   */
  tick(input: { load?: number } = {}): PushMetrics {
    const p = this.machine.profile;
    const s = this.s;
    const u = this.rng;
    // Eased, so a burst of requests ramps the host over a few ticks.
    s.load += 0.5 * (clamp(input.load ?? 0, 0, 1) - s.load);
    const towards = (r: { idle: number; busy: number }) => r.idle + s.load * (r.busy - r.idle);

    s.cpu = walk(s.cpu, towards(p.cpu), { pull: 0.3, jitter: 2.5, maxStep: 15, min: 0.5, max: 99 }, u());
    const ramT = p.ramGb.total;
    s.ram = walk(s.ram, towards(p.ramGb), {
      pull: 0.3, jitter: ramT * 0.004, maxStep: ramT * 0.03,
      min: Math.min(p.ramGb.idle * 0.9, ramT * 0.9), max: Math.min(ramT * 0.97, p.ramGb.busy * 1.1),
    }, u());
    const n = p.netBytes;
    s.netIn = walk(s.netIn, towards({ idle: n.inIdle, busy: n.inBusy }), { pull: 0.4, jitter: n.inBusy * 0.08, maxStep: n.inBusy * 0.5, min: 0, max: n.inBusy * 1.5 }, u());
    s.netOut = walk(s.netOut, towards({ idle: n.outIdle, busy: n.outBusy }), { pull: 0.4, jitter: n.outBusy * 0.08, maxStep: n.outBusy * 0.5, min: 0, max: n.outBusy * 1.5 }, u());
    // Logs and caches: the disk fills slowly.
    s.disk = clamp(s.disk + u() * 0.01, 0, p.diskGb.total);

    let gpuPercent: number | null = null;
    let gpuMemUsedGb: number | null = null;
    let gpuMemTotalGb: number | null = null;
    let gpuTempC: number | null = null;
    if (p.gpu) {
      const g = p.gpu;
      s.gpu = walk(s.gpu, towards(g.util), { pull: 0.35, jitter: 4, maxStep: 20, min: 0, max: 100 }, u());
      // vLLM preallocates its KV cache: VRAM barely moves with load.
      s.gpuMem = walk(s.gpuMem, g.memUsedGb + s.load * 0.8, { pull: 0.3, jitter: 0.15, maxStep: 1, min: g.memUsedGb - 1, max: Math.min(g.memTotalGb, g.memUsedGb + 1.5) }, u());
      gpuPercent = round(s.gpu, 1);
      gpuMemUsedGb = round(s.gpuMem, 1);
      gpuMemTotalGb = g.memTotalGb;
      gpuTempC = Math.round(clamp(g.temp.idle + g.temp.perUtil * s.gpu + (u() - 0.5) * 2, 25, 88));
    }
    const cpuTempC = p.cpuTemp
      ? Math.round(clamp(p.cpuTemp.idle + p.cpuTemp.perUtil * s.cpu + (u() - 0.5) * 2, 25, 95))
      : null;

    this.latest = {
      cpuPercent: round(s.cpu, 1),
      gpuPercent,
      ramUsedGb: round(s.ram, 2),
      ramTotalGb: ramT,
      diskUsedGb: round(s.disk, 2),
      diskTotalGb: p.diskGb.total,
      gpuTempC,
      cpuTempC,
      gpuMemUsedGb,
      gpuMemTotalGb,
      netInBytes: Math.round(s.netIn),
      netOutBytes: Math.round(s.netOut),
    };
    return this.latest;
  }

  /** The latest metrics (ticks once if none yet). */
  get metrics(): PushMetrics {
    return this.latest ?? this.tick();
  }

  registration(agent: { host: string; port: number }): AgentRegistration {
    const m = this.machine;
    return {
      machineId: m.id,
      name: m.name,
      // The address the dashboard dials: the fake agent's own.
      ip: agent.host,
      port: agent.port,
      user: m.user,
      specs: m.specs,
      codeMtime: m.codeMtime,
      bootAt: iso(this.startedAt - m.bootAgoMs),
      site: m.site,
      // Shown by the dashboard in place of the loopback ip; never dialled.
      lanIp: m.lanIp,
    };
  }

  runningInstances(): ModelInstance[] {
    return this.machine.instances.map(({ startedAgoMs, tokPerSec: _t, ttftMs: _f, ...inst }) => ({
      ...inst,
      startedAt: iso(this.startedAt - startedAgoMs),
    }));
  }

  backends(): AgentMetricsPush['backends'] {
    const lastSeen = iso(this.now());
    return this.machine.instances.map(i => ({ type: i.backend, port: i.port, status: 'running' as const, lastSeen }));
  }

  /** Served models (one per instance and name, as the agent projects them) plus models found on disk. */
  models(): PushModel[] {
    const lastSeen = iso(this.now());
    const served = this.machine.instances.flatMap(inst => {
      const loaded = new Set(inst.loadedModelNames ?? []);
      return inst.modelNames.map((name): PushModel => {
        const details = inst.modelDetails?.[name];
        return {
          name,
          displayName: name.split('/').pop() ?? name,
          type: isVisionModelName(name) ? 'vision' : 'text',
          status: loaded.has(name) ? 'running' : 'available',
          backend: inst.backend,
          ...(details?.size ? { size: details.size } : {}),
          ...(details?.quantization ? { quantization: details.quantization } : {}),
          lastSeen,
        };
      });
    });
    return [...served, ...this.machine.diskModels.map(d => ({ ...d, lastSeen }))];
  }

  incidents(): Incident[] {
    const def = this.machine.incident;
    if (!def) return [];
    const { ageMs, ...incident } = def;
    return [{ ...incident, since: iso(this.startedAt - ageMs) }];
  }

  pushPayload(): AgentMetricsPush {
    return {
      machineId: this.machine.id,
      metrics: this.metrics,
      backends: this.backends(),
      models: this.models(),
      runningInstances: this.runningInstances(),
      // As an agent in observe mode reports after its first incident scan.
      incidents: this.incidents(),
      incidentRuns: [],
      fixesEnabled: [],
    };
  }

  /** The agent's /api/processes answer: the static list, with CPU jittered by load. */
  processSnapshot(): ProcessSnapshot {
    const u = this.rng;
    const rows: ProcessRow[] = this.machine.processes.map(({ gpuMemMb: _g, ...p }) => ({
      ...p,
      cpuPercent: round(p.cpuPercent * (1 + this.s.load * 3) * (0.8 + u() * 0.4), 1),
    }));
    const gpuRows = this.machine.profile.gpu
      ? this.machine.processes.filter(p => p.gpuMemMb).map(p => ({ pid: p.pid, name: p.name, gpuMemMb: p.gpuMemMb as number }))
      : null;
    return {
      topByCpu: rows.filter(r => r.cpuPercent > 0).sort((a, b) => b.cpuPercent - a.cpuPercent),
      topByRam: [...rows].sort((a, b) => b.ramMb - a.ramMb),
      topByGpu: gpuRows,
      collectedAt: iso(this.now()),
    };
  }

  /** When the incident scan last ran (every 30 s on a real agent). */
  lastScanAt(): string {
    const now = this.now();
    return iso(now - ((now - this.startedAt) % 30_000));
  }
}

// ---- the running simulator ----

export interface SimulatorOptions {
  dashboardUrl: string;
  fleetSecret: string;
  machines?: readonly FleetMachine[];
  /** Where the fake agents listen, and the address they register. */
  host?: string;
  pushIntervalMs?: number;
  rng?: () => number;
  log?: (line: string) => void;
}

export interface RunningSimulator {
  agents: FakeAgent[];
  stop(): Promise<void>;
}

/** Registrations and first pushes in flight at once while the simulator starts. */
export const START_CONCURRENCY = 4;

/**
 * When each of `count` machines first pushes after start-up, in ms: evenly
 * spread over one interval, the last at a full interval, so no two machines
 * share a moment and none waits longer than the interval between pushes.
 */
export function pushOffsets(count: number, intervalMs: number): number[] {
  return Array.from({ length: count }, (_, i) => Math.round((intervalMs * (i + 1)) / count));
}

/**
 * Runs fn over items with at most `limit` calls in flight. After the first
 * failure no new call starts (a dashboard that refuses one machine is not
 * retried 40 times over); the calls already running settle, then it rejects
 * with that first failure.
 */
export async function eachLimited<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failure: unknown = null;
  const lane = async () => {
    while (failure === null && next < items.length) {
      const item = items[next++];
      try { await fn(item); } catch (err) { failure ??= err; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  if (failure) throw failure;
}

async function postJson(url: string, token: string, body: unknown, timeoutMs: number): Promise<number> {
  // A string body: fetch sends Content-Length, which the front server requires.
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [AGENT_TOKEN_HEADER]: token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  await res.body?.cancel().catch(() => {});
  return res.status;
}

/**
 * Starts the fake agents, registers each with the dashboard, pushes their
 * metrics every pushIntervalMs and takes machines with offlineAfterMs
 * offline. Resolves once every machine has registered and pushed once.
 */
export async function startSimulator(opts: SimulatorOptions): Promise<RunningSimulator> {
  const machines = opts.machines ?? FLEET;
  const host = opts.host ?? '127.0.0.1';
  const interval = opts.pushIntervalMs ?? 5_000;
  const log = opts.log ?? (line => console.log(line));
  const base = opts.dashboardUrl.replace(/\/+$/, '');
  const timers: NodeJS.Timeout[] = [];
  let stopped = false;

  const nodes: Array<{ m: FleetMachine; sim: MachineSim; agent: FakeAgent; token: string; online: boolean; failing: boolean }> = [];
  try {
    for (const m of machines) {
      const sim = new MachineSim(m, { rng: opts.rng });
      const token = deriveAgentToken(m.id, opts.fleetSecret);
      const agent = await startFakeAgent({ sim, token, host, port: m.agentPort });
      nodes.push({ m, sim, agent, token, online: true, failing: false });
    }
  } catch (err) {
    await Promise.all(nodes.map(n => n.agent.close()));
    throw err;
  }

  async function register(n: (typeof nodes)[number]): Promise<void> {
    const deadline = Date.now() + 30_000;
    for (;;) {
      let status = 0;
      try {
        status = await postJson(`${base}/api/agents/register`, n.token, n.sim.registration({ host, port: n.agent.port }), 10_000);
      } catch { /* the dashboard may still be warming up */ }
      if (status >= 200 && status < 300) return;
      if (status === 401 || status === 403 || Date.now() > deadline || stopped) {
        throw new Error(`${n.m.id} could not register with the dashboard (HTTP ${status || 'unreachable'}).`);
      }
      await new Promise(r => setTimeout(r, 1_000));
    }
  }

  async function push(n: (typeof nodes)[number]): Promise<boolean> {
    if (!n.online || stopped) return false;
    n.sim.tick({ load: n.agent.takeLoad() });
    let status = 0;
    try {
      status = await postJson(`${base}/api/agents/metrics`, n.token, n.sim.pushPayload(), 4_000);
    } catch { /* counted as a failure below */ }
    const ok = status >= 200 && status < 300;
    // Log changes only, not every 5 s.
    if (!ok && !n.failing) log(`[demo] ${n.m.id}: metrics push failed (HTTP ${status || 'unreachable'}); retrying every ${interval / 1000} s.`);
    if (ok && n.failing) log(`[demo] ${n.m.id}: metrics pushes work again.`);
    n.failing = !ok;
    return ok;
  }

  async function goOffline(n: (typeof nodes)[number]): Promise<void> {
    if (!n.online || stopped) return;
    n.online = false;
    await n.agent.close();
    log(`[demo] ${n.m.id} went offline: its agent stopped pushing and closed its port. The dashboard marks it offline once its metrics are 30 s old.`);
  }

  try {
    await eachLimited(nodes, START_CONCURRENCY, register);
    let failed = false;
    await eachLimited(nodes, START_CONCURRENCY, async n => { if (!(await push(n))) failed = true; });
    if (failed) throw new Error('The first metrics push failed; see the messages above.');
  } catch (err) {
    stopped = true;
    await Promise.all(nodes.map(n => n.agent.close()));
    throw err;
  }

  // Each machine on its own beat: first at its offset, then every interval.
  const offsets = pushOffsets(nodes.length, interval);
  nodes.forEach((n, i) => {
    timers.push(setTimeout(() => {
      if (stopped) return;
      void push(n);
      timers.push(setInterval(() => { void push(n); }, interval));
    }, offsets[i]));
  });
  for (const n of nodes) {
    if (n.m.offlineAfterMs != null) timers.push(setTimeout(() => { void goOffline(n); }, n.m.offlineAfterMs));
  }

  return {
    agents: nodes.map(n => n.agent),
    async stop() {
      stopped = true;
      for (const t of timers) clearTimeout(t);
      await Promise.all(nodes.map(n => n.agent.close()));
    },
  };
}
