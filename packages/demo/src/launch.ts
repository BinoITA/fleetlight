// The `pnpm demo` launcher's parts, apart from cli.ts (which runs as soon as
// it is imported) so they can be tested: argument parsing, the fleet summary,
// the port probe, the stale-build check, password hashing and the shutdown
// sequence.
import { randomBytes, scrypt } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DEFAULT_MACHINES, FLEET, MAX_MACHINES, buildFleet, type FleetMachine } from './fleet.js';

export const DEFAULT_PORT = 3030;

export const USAGE = `Usage: pnpm demo [--port <port>] [--machines <n>] [--rebuild]
  --port <port>    dashboard port (default ${DEFAULT_PORT})
  --machines <n>   simulated machines, 1 to ${MAX_MACHINES} (default ${DEFAULT_MACHINES})
  --rebuild        run \`pnpm build\` even if the current build looks fresh`;

/** A bad command line: cli.ts prints the message and exits 1. */
export class ArgError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArgError';
  }
}

export interface DemoArgs { port: number; machines: number; rebuild: boolean; help: boolean }

/** A whole number from min to max, or null. */
function wholeNumber(value: string | undefined, min: number, max: number): number | null {
  const n = value === undefined || value.trim() === '' ? NaN : Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

export function parseArgs(argv: string[]): DemoArgs {
  let port = DEFAULT_PORT;
  let machines = DEFAULT_MACHINES;
  let rebuild = false;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') continue; // pnpm may pass its separator through
    if (a === '-h' || a === '--help') { help = true; continue; }
    if (a === '--rebuild') { rebuild = true; continue; }
    const [name, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, null];
    if (name !== '--port' && name !== '--machines') throw new ArgError(`Unknown option: ${a}\n${USAGE}`);
    const value = inline ?? argv[++i];
    if (name === '--port') {
      const n = wholeNumber(value, 1, 65535);
      if (n === null) throw new ArgError(`--port needs a port number from 1 to 65535, not ${JSON.stringify(value ?? '')}.`);
      port = n;
    } else {
      const n = wholeNumber(value, 1, MAX_MACHINES);
      if (n === null) throw new ArgError(`--machines needs a whole number from 1 to ${MAX_MACHINES}, not ${JSON.stringify(value ?? '')}.`);
      machines = n;
    }
  }
  // After every option: the agents' ports depend on --machines, given before or after --port.
  const fleet = buildFleet(machines);
  const agent = fleet.find(m => m.agentPort === port);
  if (agent) {
    const { first, last } = agentPortRange(fleet);
    throw new ArgError(`--port ${port} is used by the demo's fake agent for ${agent.id} (with ${machines} machine${machines === 1 ? '' : 's'} the agents take ${first}-${last}). Pick another dashboard port, for example --port ${DEFAULT_PORT}.`);
  }
  return { port, machines, rebuild, help };
}

/** The lowest and highest port the fleet's fake agents take on 127.0.0.1. */
export function agentPortRange(fleet: readonly FleetMachine[]): { first: number; last: number } {
  const ports = fleet.map(m => m.agentPort);
  return { first: Math.min(...ports), last: Math.max(...ports) };
}

// ---- what the banner says about the fleet ----

const listOf = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** The banner's lines about the simulated machines, from the fleet's own data. */
export function fleetSummary(fleet: readonly FleetMachine[]): string[] {
  const isDefault = fleet.length === FLEET.length && fleet.every((m, i) => m === FLEET[i]);
  if (isDefault) {
    return [
      'Four simulated machines: gpu-box-1 (2x NVIDIA, vLLM), mac-studio (Apple Silicon, MLX and llama.cpp),',
      'edge-node (Ollama) and old-box, whose agent stops after 30 s (it shows offline at about 60 s).',
    ];
  }
  if (fleet.length < FLEET.length) {
    return [`${fleet.length === 1 ? 'One simulated machine' : `${fleet.length} simulated machines`}: ${listOf(fleet.map(m => m.id))}.`];
  }
  const extras = fleet.slice(FLEET.length);
  const sites = [...new Set(extras.map(m => m.site))].sort();
  const offline = fleet.filter(m => m.offlineAfterMs != null).map(m => m.id);
  const trouble: string[] = [];
  for (const m of extras) {
    const disk = (m.profile.diskGb.used / m.profile.diskGb.total) * 100;
    if (disk >= 90) trouble.push(`${m.id}'s disk is ${Math.round(disk)}% full`);
    const gpu = m.profile.gpu;
    if (gpu && (gpu.memUsedGb / gpu.memTotalGb) * 100 >= 95) trouble.push(`${m.id}'s VRAM is ${Math.round((gpu.memUsedGb / gpu.memTotalGb) * 100)}% used`);
  }
  const lines = [
    `${fleet.length} simulated machines: the default four plus ${extras.length} more (gpu-box-N, mac-studio-N, edge-N) at the sites ${listOf(sites)}.`,
  ];
  if (offline.length) lines.push(`${listOf(offline)} stop${offline.length === 1 ? 's' : ''} reporting after 30 s (shown offline at about 60 s).`);
  if (trouble.length) lines.push(`Also in trouble: ${trouble.join('; ')}.`);
  return lines;
}

// ---- the build ----

/** Where the sources and the standalone build live. */
export interface BuildLayout {
  /** The repo root; problems name files relative to it. */
  root: string;
  dashboard: string;
  shared: string;
  /** .next/standalone/packages/dashboard inside the dashboard package. */
  standalone: string;
}

export function repoLayout(root: string): BuildLayout {
  const dashboard = path.join(root, 'packages/dashboard');
  return {
    root,
    dashboard,
    shared: path.join(root, 'packages/shared'),
    standalone: path.join(dashboard, '.next/standalone/packages/dashboard'),
  };
}

/**
 * The build stamp for a demo build: "<version>-demo", with the version from
 * the root package.json, the same shape as the installer's "<version>-<sha>".
 * The sidebar shows the part before the dash; an unstamped build shows "dev".
 */
export function demoAppVersion(root: string): string {
  let version = '';
  try {
    const parsed: unknown = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    const v = (parsed as { version?: unknown } | null)?.version;
    if (typeof v === 'string') version = v;
  } catch { /* missing or unreadable package.json: fall back below */ }
  return `${version ? version.replace(/[^A-Za-z0-9._-]/g, '_') : '0.0.0'}-demo`;
}

/** Newest file under the given paths (skipping node_modules, build output and dot files). */
export function newestFile(paths: string[]): { file: string; mtimeMs: number } | null {
  let best: { file: string; mtimeMs: number } | null = null;
  const visit = (p: string) => {
    let st;
    try { st = statSync(p); } catch { return; }
    if (st.isDirectory()) {
      for (const name of readdirSync(p)) {
        if (name === 'node_modules' || name === '.next' || name === 'dist' || name.startsWith('.')) continue;
        visit(path.join(p, name));
      }
    } else if (!best || st.mtimeMs > best.mtimeMs) {
      best = { file: p, mtimeMs: st.mtimeMs };
    }
  };
  for (const p of paths) visit(p);
  return best;
}

/**
 * Why the current build cannot be used, or [] when it can. The same checks as
 * the dashboard's live front-server test (front server copied and the
 * server.js shim in place), plus: no source file newer than the build.
 */
export function buildProblems(l: BuildLayout): string[] {
  if (!existsSync(path.join(l.standalone, 'server.mjs'))) return ['there is no build yet'];
  const problems: string[] = [];
  for (const f of ['server.mjs', 'bodyCaps.mjs']) {
    const built = path.join(l.standalone, f);
    if (!existsSync(built) || readFileSync(built, 'utf8') !== readFileSync(path.join(l.dashboard, f), 'utf8')) {
      problems.push(`${f} changed since the build`);
    }
  }
  const shim = path.join(l.standalone, 'server.js');
  if (!existsSync(shim) || !readFileSync(shim, 'utf8').includes("import('./server.mjs')")) {
    problems.push('the built server.js is not the server.mjs shim');
    return problems;
  }
  // The shim is written last (scripts/standalone-postbuild.mjs): its time is the build's.
  const builtAt = statSync(shim).mtimeMs;
  const newest = newestFile([
    path.join(l.dashboard, 'src'), path.join(l.dashboard, 'public'),
    ...['next.config.mjs', 'tailwind.config.ts', 'postcss.config.mjs', 'package.json'].map(f => path.join(l.dashboard, f)),
    path.join(l.shared, 'src'), path.join(l.shared, 'package.json'),
  ]);
  if (newest && newest.mtimeMs > builtAt) problems.push(`${path.relative(l.root, newest.file)} is newer than the build`);
  return problems;
}

// ---- ports and secrets ----

/** True when something already listens on host:port, or the port cannot be bound. */
export async function portBusy(port: number, host: string): Promise<boolean> {
  const answers = await new Promise<boolean>(resolve => {
    const s = net.connect({ port, host });
    s.setTimeout(1_000, () => { s.destroy(); resolve(false); });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
  if (answers) return true;
  return new Promise<boolean>(resolve => {
    const srv = net.createServer();
    srv.once('error', () => resolve(true));
    srv.listen(port, host, () => srv.close(() => resolve(false)));
  });
}

/** scrypt$N$r$p$salt$hash, as scripts/hash-password.mjs and the dashboard's password.ts make it. */
export function hashPassword(password: string): Promise<string> {
  const N = 2 ** 15, r = 8, p = 1;
  const salt = randomBytes(16);
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, { N, r, p, maxmem: 64 * 1024 * 1024 }, (err, key) => {
      if (err) reject(err);
      else resolve(`scrypt$${N}$${r}$${p}$${salt.toString('base64url')}$${key.toString('base64url')}`);
    });
  });
}

/** 32 random bytes, base64url: 43 characters (the dashboard needs 32 or more). */
export const secret = () => randomBytes(32).toString('base64url');

// ---- stopping ----

/** What shutdown needs of the dashboard process (a ChildProcess fits). */
export interface ChildLike {
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: 'exit', listener: (...args: unknown[]) => void): unknown;
}

export function waitForExit(child: ChildLike, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise(resolve => {
    const t = setTimeout(() => resolve(false), ms);
    child.once('exit', () => { clearTimeout(t); resolve(true); });
  });
}

/** The running pieces; null until started. Read when shutdown runs. */
export interface DemoParts {
  seed: { stop(): void } | null;
  sim: { stop(): Promise<void> } | null;
  child: ChildLike | null;
}

export interface ShutdownDeps {
  parts: DemoParts;
  /** The run's temporary folder (database, HOME): removed on the way out. */
  tmpDir: string;
  exit: (code: number) => void;
  log?: (line: string) => void;
  /** How long the dashboard gets after SIGTERM before SIGKILL. */
  killGraceMs?: number;
}

/**
 * The one way the demo stops (signal, dashboard exit or error): stop the
 * traffic, close the fake agents, stop the dashboard (SIGTERM, then SIGKILL),
 * delete the temporary folder, exit. A second call while it runs, or after,
 * does nothing.
 */
export function createShutdown(deps: ShutdownDeps): { shutdown(code: number, reason?: string): Promise<void>; readonly started: boolean } {
  const log = deps.log ?? (line => console.log(line));
  const grace = deps.killGraceMs ?? 5_000;
  let started = false;
  return {
    get started() { return started; },
    async shutdown(code, reason) {
      if (started) return;
      started = true;
      const { seed, sim, child } = deps.parts;
      if (reason) log(`\n[demo] ${reason}`);
      log('[demo] Stopping...');
      try { seed?.stop(); } catch { /* keep going: the rest must still run */ }
      await sim?.stop().catch(() => {});
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        if (!(await waitForExit(child, grace))) {
          child.kill('SIGKILL');
          await waitForExit(child, 2_000);
        }
      }
      rmSync(deps.tmpDir, { recursive: true, force: true });
      log(`[demo] Stopped. Removed ${deps.tmpDir}.`);
      deps.exit(code);
    },
  };
}
