import type { IncidentFix, IncidentPlaybook } from '@fleetlight/shared';
import type { SupervisorKind } from './observe.js';

// What a fix acts on. Kept agent-side (not on the wire): the dashboard only
// ever sends an incident key + fix id, and the recipe is rebuilt from a fresh
// detection.
export type IncidentTarget =
  | { kind: 'pm2-fleet'; apps: string[]; ports: number[] }
  | { kind: 'service'; supervisor: SupervisorKind; id: string; ports: number[] };

export interface RecipeStep {
  label: string;
  argv: string[];
  timeoutMs: number;
  env?: Record<string, string>;
  // The sudo password goes to stdin; it is never part of argv.
  password?: boolean;
  detached?: boolean;
}

export type VerifySpec =
  | { kind: 'pm2-settle'; apps: string[]; ports: number[]; timeoutMs: number }
  | { kind: 'ports'; ports: number[]; timeoutMs: number }
  | { kind: 'service-quiet'; supervisor: SupervisorKind; id: string; quietMs: number }
  | { kind: 'none' };

export interface Recipe {
  fixId: string;
  steps: RecipeStep[];
  verify: VerifySpec;
  touchesModels: boolean;
  needsPassword: boolean;
}

export interface RecipeContext {
  uid: number;
  pm2Bin: string | null;
  pm2Env: Record<string, string>;
  pm2LaunchAgentLabel: string | null;
  // A console (GUI) login exists, so gui/<uid> can host a fresh pm2 daemon.
  consoleSession: boolean;
  systemdEnv: Record<string, string>;
}

export const FIX_IDS_BY_PLAYBOOK: Record<IncidentPlaybook, string[]> = {
  'pm2-stale-session': ['restart-pm2-fleet'],
  zombie: ['restart-server'],
  'crash-loop': ['stop', 'stop-disable', 'restart'],
  'port-taken': ['stop'],
  'dead-enabled': ['disable'],
};

const FIX_TEXT: Record<string, { label: string; description: string }> = {
  'restart-pm2-fleet': { label: 'Restart the pm2 fleet', description: 'Stop the stale pm2 daemon and let the pm2 LaunchAgent start a fresh one inside the current login session, then check that every model answers. Every pm2 model restarts.' },
  'restart-server': { label: 'Restart this server', description: 'Restart this one server through its supervisor (pm2, LaunchAgent or systemd user unit), then check that it answers.' },
  stop: { label: 'Stop', description: 'Stop the service. pm2 apps come back at the next login (the pm2 LaunchAgent starts its ecosystem file); LaunchAgents at the next login; systemd units at the next boot if enabled.' },
  'stop-disable': { label: 'Stop and disable', description: 'Stop the service and keep it from starting again at the next login or boot.' },
  restart: { label: 'Restart', description: 'Restart the service once, for a failure that may be transient.' },
  disable: { label: 'Disable', description: 'Keep this stopped unit from starting again at the next boot. Nothing running is touched.' },
};

const SAFE_ID = /^[A-Za-z0-9@._:-]{1,200}$/;

function stripSudoFlags(argv: string[]): string[] {
  if (argv[0] !== 'sudo') return argv;
  const out = ['sudo'];
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '-S') continue;
    if (argv[i] === '-p') { i++; continue; }
    out.push(...argv.slice(i));
    break;
  }
  return out;
}

export function displayCommand(step: RecipeStep): string {
  const argv = step.password ? stripSudoFlags(step.argv) : step.argv;
  return argv.map(a => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');
}

function serviceRecipe(t: Extract<IncidentTarget, { kind: 'service' }>, fixId: string, ctx: RecipeContext): Recipe | { error: string } {
  const { supervisor, id } = t;
  if (!SAFE_ID.test(id)) return { error: 'invalid service name' };
  if (supervisor === 'pm2' && !ctx.pm2Bin) return { error: 'pm2 not found on this host' };
  const domainTarget = `gui/${ctx.uid}/${id}`;
  const pm2 = (verb: string): RecipeStep => ({ label: `pm2 ${verb} ${id}`, argv: [ctx.pm2Bin as string, verb, id], timeoutMs: 60_000, env: ctx.pm2Env });
  const lc = (args: string[]): RecipeStep => ({ label: `launchctl ${args[0]} ${id}`, argv: ['launchctl', ...args], timeoutMs: 30_000 });
  const sc = (verb: string): RecipeStep => ({ label: `systemctl --user ${verb} ${id}`, argv: ['systemctl', '--user', verb, id], timeoutMs: 60_000, env: ctx.systemdEnv });
  const quiet: VerifySpec = { kind: 'service-quiet', supervisor, id, quietMs: 60_000 };
  const servesModels = t.ports.length > 0;

  switch (fixId) {
    case 'stop': {
      const step = supervisor === 'pm2' ? pm2('stop') : supervisor === 'launchd' ? lc(['bootout', domainTarget]) : sc('stop');
      return { fixId, steps: [step], verify: quiet, touchesModels: servesModels, needsPassword: false };
    }
    case 'stop-disable': {
      if (supervisor === 'pm2') return { error: 'pm2 has no disable: the pm2 LaunchAgent starts every app in its ecosystem file at login' };
      const steps = supervisor === 'launchd' ? [lc(['bootout', domainTarget]), lc(['disable', domainTarget])] : [sc('stop'), sc('disable')];
      return { fixId, steps, verify: quiet, touchesModels: servesModels, needsPassword: false };
    }
    case 'restart':
    case 'restart-server': {
      const step = supervisor === 'pm2' ? pm2('restart') : supervisor === 'launchd' ? lc(['kickstart', '-k', domainTarget]) : sc('restart');
      const verify: VerifySpec = servesModels ? { kind: 'ports', ports: t.ports, timeoutMs: 10 * 60_000 } : quiet;
      return { fixId, steps: [step], verify, touchesModels: servesModels, needsPassword: false };
    }
    case 'disable':
      if (supervisor !== 'systemd') return { error: 'disable applies to systemd units only' };
      return { fixId, steps: [sc('disable')], verify: { kind: 'none' }, touchesModels: false, needsPassword: false };
  }
  return { error: `fix '${fixId}' does not apply to a ${supervisor} service` };
}

export function buildRecipe(target: IncidentTarget, fixId: string, ctx: RecipeContext): Recipe | { error: string } {
  if (target.kind === 'service') return serviceRecipe(target, fixId, ctx);
  if (target.kind === 'pm2-fleet' && fixId === 'restart-pm2-fleet') {
    if (!ctx.pm2Bin) return { error: 'pm2 not found on this host' };
    if (!ctx.pm2LaunchAgentLabel) return { error: 'no LaunchAgent runs pm2 here (set pm2LaunchAgentLabel in the agent config file)' };
    if (!ctx.consoleSession) return { error: 'nobody is logged in on the console, so there is no GUI session to start pm2 in' };
    if (!SAFE_ID.test(ctx.pm2LaunchAgentLabel)) return { error: 'invalid LaunchAgent label' };
    return {
      fixId,
      steps: [
        // Fails (and stops the run before anything is killed) when the GUI
        // domain or the LaunchAgent isn't there to start pm2 again.
        { label: 'Check the pm2 LaunchAgent is loaded in the login session', argv: ['launchctl', 'print', `gui/${ctx.uid}/${ctx.pm2LaunchAgentLabel}`], timeoutMs: 10_000 },
        { label: 'Stop the stale pm2 daemon', argv: [ctx.pm2Bin, 'kill'], timeoutMs: 60_000, env: ctx.pm2Env },
        { label: 'Start pm2 from its LaunchAgent in the login session', argv: ['launchctl', 'kickstart', '-k', `gui/${ctx.uid}/${ctx.pm2LaunchAgentLabel}`], timeoutMs: 30_000 },
      ],
      verify: { kind: 'pm2-settle', apps: target.apps, ports: target.ports, timeoutMs: 10 * 60_000 },
      touchesModels: true,
      needsPassword: false,
    };
  }
  return { error: `fix '${fixId}' does not apply here` };
}

export function fixesFor(playbook: IncidentPlaybook, target: IncidentTarget, ctx: RecipeContext, playbookEnabled: boolean): IncidentFix[] {
  const out: IncidentFix[] = [];
  for (const fixId of FIX_IDS_BY_PLAYBOOK[playbook]) {
    const text = FIX_TEXT[fixId];
    const r = buildRecipe(target, fixId, ctx);
    if ('error' in r) {
      // pm2 simply has no disable: don't offer a button that can never work.
      if (fixId === 'stop-disable' && target.kind === 'service' && target.supervisor === 'pm2') continue;
      out.push({ id: fixId, ...text, commands: [], touchesModels: false, needsPassword: false, enabled: false, disabledReason: r.error });
      continue;
    }
    out.push({
      id: fixId, ...text,
      commands: r.steps.map(displayCommand),
      touchesModels: r.touchesModels,
      needsPassword: r.needsPassword,
      enabled: playbookEnabled,
      ...(playbookEnabled ? {} : { disabledReason: `observe mode: fixes for ${playbook} are not enabled on this agent (incidentFixes in the agent config file)` }),
    });
  }
  return out;
}
