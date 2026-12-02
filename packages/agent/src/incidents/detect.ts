import type { Incident, IncidentEvidence, IncidentPlaybook, IncidentSeverity } from '@fleetlight/shared';
import { isBindError, parseBindPort, recentMetalFailures, type ServiceObservation } from './observe.js';
import { fixesFor, type IncidentTarget, type RecipeContext } from './recipes.js';
import type { PortOwner } from './sources/portOwner.js';

export const CRASH_LOOP_MIN_RESTARTS = 5;

export interface DetectInput {
  now: number;
  // logTail filled for every pm2 app and for every looping/failed service.
  services: ServiceObservation[];
  restartDeltas: Record<string, number>;
  servicePorts: Record<string, number[]>;
  portOwners: Record<number, PortOwner | null>;
  // macOS hosts running pm2 only.
  pm2Session?: { godDaemonStart: number; consoleLoginStart: number | null };
  ctx: RecipeContext;
  fixesEnabled: ReadonlySet<string>;
  ignore: ReadonlySet<string>;
  firstSeen: ReadonlyMap<string, number>;
}

export interface DetectedIncident { incident: Incident; target: IncidentTarget }

export function isLooping(s: ServiceObservation, deltas: Record<string, number>): boolean {
  return s.watch && ((deltas[s.key] ?? 0) >= CRASH_LOOP_MIN_RESTARTS || s.failed);
}

const iso = (ms: number) => new Date(ms).toISOString();

function shortCommand(cmd: string): string {
  const s = cmd.replace(/^\S*\//, ''); // program basename + args
  return s.length > 60 ? s.slice(0, 59) + '…' : s;
}

export function detectIncidents(input: DetectInput): DetectedIncident[] {
  const out: DetectedIncident[] = [];
  const make = (
    key: string, playbook: IncidentPlaybook, severity: IncidentSeverity, title: string, summary: string,
    evidence: IncidentEvidence[], target: IncidentTarget, extra: { logTail?: string[]; ports?: number[] } = {},
  ): DetectedIncident => ({
    incident: {
      key, playbook, severity, title, summary,
      since: iso(input.firstSeen.get(key) ?? input.now),
      evidence,
      ...(extra.logTail && extra.logTail.length > 0 ? { logTail: extra.logTail } : {}),
      ...(extra.ports && extra.ports.length > 0 ? { ports: extra.ports } : {}),
      fixes: fixesFor(playbook, target, input.ctx, input.fixesEnabled.has(playbook)),
    },
    target,
  });
  const visible = input.services.filter(s => !input.ignore.has(s.id) && !input.ignore.has(s.key));

  // 1. pm2 fleet after a logout or a WindowServer crash.
  const pm2Apps = visible.filter(s => s.supervisor === 'pm2');
  const metalHit = new Set<string>();
  if (input.pm2Session && pm2Apps.length > 0) {
    const failures = pm2Apps
      .map(s => ({ s, lines: recentMetalFailures(s.logTail, input.now) }))
      .filter(f => f.lines.length > 0);
    for (const f of failures) metalHit.add(f.s.key);
    const { godDaemonStart, consoleLoginStart } = input.pm2Session;
    const latent = consoleLoginStart != null && godDaemonStart < consoleLoginStart;
    if (failures.length > 0 || latent) {
      const critical = failures.length > 0;
      const ports = [...new Set(pm2Apps.flatMap(s => input.servicePorts[s.key] ?? []))].sort((a, b) => a - b);
      out.push(make(
        'pm2-stale-session', 'pm2-stale-session', critical ? 'critical' : 'warn',
        critical ? `pm2 models can't use Metal (${failures.length} app${failures.length === 1 ? '' : 's'})` : 'pm2 daemon is older than the current login session',
        critical
          ? 'pm2 apps fail with MTLCompilerService errors because the pm2 daemon lives outside the current GUI login session. A fresh daemon started by the pm2 LaunchAgent fixes it.'
          : 'Nothing fails yet, but the pm2 daemon started before the current login session, so the next restart of any pm2 app will fail to initialise Metal.',
        [
          { label: 'pm2 daemon started', value: iso(godDaemonStart) },
          { label: 'console login session', value: consoleLoginStart != null ? iso(consoleLoginStart) : 'nobody logged in' },
          ...pm2Apps.map(s => ({ label: s.id, value: `${s.status}, ${s.restarts ?? '?'} restarts${metalHit.has(s.key) ? ', Metal errors in the last 15 min' : ''}` })),
        ],
        { kind: 'pm2-fleet', apps: pm2Apps.map(s => s.id), ports },
        { logTail: failures[0]?.lines.slice(-3), ports },
      ));
    }
  }

  // 3 + 4. Crash loops; a loop on a port someone else holds is port-taken.
  for (const s of visible) {
    if (!isLooping(s, input.restartDeltas) || metalHit.has(s.key)) continue;
    const ports = input.servicePorts[s.key] ?? [];
    const delta = input.restartDeltas[s.key] ?? 0;
    const target: IncidentTarget = { kind: 'service', supervisor: s.supervisor, id: s.id, ports };
    const base: IncidentEvidence[] = [
      { label: 'supervisor', value: s.supervisor },
      { label: 'status', value: s.status },
      { label: 'restarts in the last 10 min', value: String(delta) },
      ...(s.restarts != null ? [{ label: 'restarts total', value: String(s.restarts) }] : []),
      ...(s.lastExit ? [{ label: 'last exit', value: s.lastExit }] : []),
    ];
    if (isBindError(s.logTail)) {
      const port = parseBindPort(s.logTail, s.args);
      const owner = port != null ? input.portOwners[port] : null;
      if (port != null && owner && owner.pid !== s.pid) {
        out.push(make(
          `port-taken:${s.key}`, 'port-taken', 'critical',
          `${s.id} can't start: port ${port} is held by ${shortCommand(owner.command)}${owner.pid ? ` (pid ${owner.pid})` : ''}`,
          `${s.id} keeps restarting because another process listens on :${port}. Stopping ${s.id} ends the restart loop; whether to stop the other process is a human decision.`,
          [
            ...base,
            { label: `:${port} held by`, value: owner.command },
            ...(owner.pid ? [{ label: 'holder pid', value: String(owner.pid) }] : []),
            ...(owner.user ? [{ label: 'holder user', value: owner.user }] : []),
            ...(owner.startedAt ? [{ label: 'holder started', value: owner.startedAt }] : []),
            ...(owner.cwd ? [{ label: 'holder folder', value: owner.cwd }] : []),
          ],
          { ...target, ports: [port] },
          { logTail: s.logTail.slice(-20), ports: [port] },
        ));
        continue;
      }
    }
    out.push(make(
      `crash-loop:${s.key}`, 'crash-loop', 'critical',
      s.failed && delta < 5 ? `${s.id} has stopped after failing` : `${s.id} keeps restarting (${delta} restarts in 10 min)`,
      `The ${s.supervisor} service ${s.id} is ${s.failed ? 'in a failed state' : 'restarting over and over'}. The log tail usually says why.`,
      base, target, { logTail: s.logTail.slice(-20), ports },
    ));
  }

  // 3b. Stopped but enabled (systemd): maybe deliberate, so info only.
  for (const s of visible) {
    if (!s.deadEnabled || isLooping(s, input.restartDeltas)) continue;
    out.push(make(
      `dead-enabled:${s.key}`, 'dead-enabled', 'info',
      `${s.id} is stopped but will start again at the next boot`,
      'The unit is enabled with a restart policy but not running. That can be deliberate (stopped by hand to free the GPU); disable it if it should stay off after a reboot.',
      [{ label: 'status', value: s.status }, ...(s.lastExit ? [{ label: 'last exit status', value: s.lastExit }] : [])],
      { kind: 'service', supervisor: s.supervisor, id: s.id, ports: [] },
    ));
  }

  return out;
}
