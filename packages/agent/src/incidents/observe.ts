import type { Pm2App } from './sources/pm2.js';
import type { LaunchdJob } from './sources/launchd.js';
import type { SystemdUnit } from './sources/systemdUser.js';
import { parsePm2LogTime } from './sources/logTail.js';

export type SupervisorKind = 'pm2' | 'launchd' | 'systemd';

// One supervised service, whatever keeps it alive. logTail starts empty and is
// filled by the scan only where needed (pm2 apps, looping or failed services).
export interface ServiceObservation {
  supervisor: SupervisorKind;
  id: string;
  key: string;
  pid: number | null;
  restarts: number | null;
  status: string;
  failed: boolean;
  deadEnabled: boolean;
  // false = never a crash-loop candidate (launchd interval jobs).
  watch: boolean;
  lastExit?: string;
  logPath?: string;
  args: string[];
  logTail: string[];
}

export const serviceKey = (s: SupervisorKind, id: string): string => `${s}:${id}`;

export function fromPm2(apps: Pm2App[]): ServiceObservation[] {
  return apps.map(a => ({
    supervisor: 'pm2', id: a.name, key: serviceKey('pm2', a.name), pid: a.pid, restarts: a.restarts,
    // 'stopped' = someone stopped it (or our Stop fix did): not trying, so not looping.
    status: a.status, failed: a.status === 'errored', deadEnabled: false, watch: a.status !== 'stopped',
    logPath: a.errLog, args: a.args, logTail: [],
  }));
}

// Only KeepAlive jobs: Google's updater agents run on intervals and their
// `runs` counter grows by design.
export function fromLaunchd(jobs: LaunchdJob[]): ServiceObservation[] {
  return jobs.map(j => ({
    supervisor: 'launchd', id: j.label, key: serviceKey('launchd', j.label), pid: j.pid, restarts: j.runs,
    status: j.state, failed: false, deadEnabled: false, watch: j.keepAlive,
    ...(j.lastExitCode ? { lastExit: j.lastExitCode } : {}),
    logPath: j.stderrPath, args: j.arguments, logTail: [],
  }));
}

export function fromSystemd(units: SystemdUnit[]): ServiceObservation[] {
  return units.map(u => ({
    supervisor: 'systemd', id: u.id, key: serviceKey('systemd', u.id), pid: u.mainPid, restarts: u.nRestarts,
    status: `${u.activeState}/${u.subState}`,
    failed: u.activeState === 'failed' && u.restart !== 'no',
    deadEnabled: u.activeState === 'inactive' && u.unitFileState === 'enabled' && u.restart !== 'no',
    // inactive = stopped, not retrying; dead-but-enabled is reported on its own.
    watch: u.activeState !== 'inactive',
    ...(u.execMainStatus != null ? { lastExit: String(u.execMainStatus) } : {}),
    args: [], logTail: [],
  }));
}

export const METAL_RE = /MTLCompilerService|error 141 - Reentrancy avoided/;
export const BIND_RE = /address already in use|EADDRINUSE|\[Errno (?:48|98)\]/i;

export function isBindError(lines: string[]): boolean {
  return lines.some(l => BIND_RE.test(l));
}

export function parsePortArg(args: string[]): number | null {
  for (let i = 0; i < args.length; i++) {
    const eq = args[i].match(/^--port=(\d{2,5})$/);
    if (eq) return Number(eq[1]);
    if (args[i] === '--port' && /^\d{2,5}$/.test(args[i + 1] ?? '')) return Number(args[i + 1]);
  }
  // pm2 args can be one string, and launchd agents often wrap `bash -c "… --port N …"`.
  const joined = args.join(' ').match(/--port[= ](\d{2,5})\b/);
  return joined ? Number(joined[1]) : null;
}

// Newest bind error first: uvicorn prints ('0.0.0.0', 8090), node ":::18555".
export function parseBindPort(lines: string[], args: string[]): number | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!BIND_RE.test(l)) continue;
    const tuple = l.match(/\(\s*'[^']*'\s*,\s*(\d{2,5})\s*\)/);
    if (tuple) return Number(tuple[1]);
    const colon = l.match(/(?:bind|listen)[^\n]*?:(\d{2,5})\b/i);
    if (colon) return Number(colon[1]);
  }
  return parsePortArg(args);
}

export function recentMetalFailures(lines: string[], now: number, windowMs = 15 * 60_000): string[] {
  return lines.filter(l => {
    if (!METAL_RE.test(l)) return false;
    const t = parsePm2LogTime(l);
    return t != null && now - t <= windowMs && t <= now + 60_000;
  });
}
