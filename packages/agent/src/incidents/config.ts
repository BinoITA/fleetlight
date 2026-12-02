import { readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { INCIDENT_PLAYBOOKS, type IncidentPlaybook } from '@fleetlight/shared';

// Incident settings live in a user-owned JSON file (FLEETLIGHT_AGENT_CONFIG,
// default ~/.config/fleetlight/agent.json) so they can change without sudo:
// the agents' launchd/systemd units may be root-owned. Env vars win over the file. Re-read on every scan and fix
// request, so enabling fixes is a file edit, not an agent restart.
export interface IncidentConfig {
  // Playbooks whose fix buttons work. Empty = observe mode.
  fixesEnabled: IncidentPlaybook[];
  dashboardFallbackUrl?: string;
  pm2Bin?: string;
  pm2Home?: string;
  pm2LaunchAgentLabel?: string;
  // pm2 names, launchd labels, systemd unit ids or `<supervisor>:<id>` keys.
  ignore: string[];
  scanIntervalMs: number;
}

export const DEFAULT_SCAN_INTERVAL_MS = 30_000;
const MIN_SCAN_INTERVAL_MS = 10_000;

type Env = Record<string, string | undefined>;

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function list(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string').map(s => s.trim()).filter(Boolean);
  if (typeof v === 'string') return v.split(',').map(s => s.trim()).filter(Boolean);
  return [];
}

function playbooks(v: unknown): IncidentPlaybook[] {
  const items = list(v);
  if (items.includes('all')) return [...INCIDENT_PLAYBOOKS];
  return items.filter((i): i is IncidentPlaybook => (INCIDENT_PLAYBOOKS as readonly string[]).includes(i));
}

export function parseIncidentConfig(fileContents: string | undefined, env: Env): IncidentConfig {
  let file: Record<string, unknown> = {};
  if (fileContents) {
    try {
      const parsed = JSON.parse(fileContents) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) file = parsed as Record<string, unknown>;
    } catch { /* unparsable — defaults, i.e. observe mode */ }
  }
  const pick = (envKey: string, fileKey: string): unknown => (env[envKey] !== undefined ? env[envKey] : file[fileKey]);
  const interval = Number(pick('INCIDENT_SCAN_INTERVAL', 'scanIntervalMs'));
  return {
    fixesEnabled: playbooks(pick('INCIDENT_FIXES', 'incidentFixes')),
    dashboardFallbackUrl: str(pick('DASHBOARD_FALLBACK_URL', 'dashboardFallbackUrl'))?.replace(/\/+$/, ''),
    pm2Bin: str(pick('PM2_BIN', 'pm2Bin')),
    pm2Home: str(pick('PM2_HOME', 'pm2Home')),
    pm2LaunchAgentLabel: str(pick('PM2_LAUNCH_AGENT_LABEL', 'pm2LaunchAgentLabel')),
    ignore: list(pick('INCIDENT_IGNORE', 'incidentIgnore')),
    scanIntervalMs: Number.isFinite(interval) && interval > 0 ? Math.max(MIN_SCAN_INTERVAL_MS, interval) : DEFAULT_SCAN_INTERVAL_MS,
  };
}

// The agent's settings file. FLEETLIGHT_AGENT_CONFIG overrides the default
// ~/.config/fleetlight/agent.json; the pid file lives in the same directory.
export function agentConfigPath(env: Env = process.env, home: string = homedir()): string {
  return env.FLEETLIGHT_AGENT_CONFIG?.trim() || join(home, '.config', 'fleetlight', 'agent.json');
}

export function loadIncidentConfig(env: Env = process.env): IncidentConfig {
  let contents: string | undefined;
  try { contents = readFileSync(agentConfigPath(env), 'utf8'); } catch { /* no file — defaults */ }
  return parseIncidentConfig(contents, env);
}
