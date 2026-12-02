import { readFileSync } from 'fs';
import { agentConfigPath } from './incidents/config.js';
import { MIN_AGENT_TOKEN_LENGTH } from './auth.js';

// Who the agent is and where it reports. Each value comes from the
// environment first, then from the agent config file (FLEETLIGHT_AGENT_CONFIG,
// default ~/.config/fleetlight/agent.json), so service units need not carry
// the token:
//
//   AGENT_TOKEN   / agentToken    this machine's token (print-agent-token.mjs)
//   DASHBOARD_URL / dashboardUrl  the dashboard to register and push to
//   MACHINE_ID    / machineId     unset = standalone (no registration or push)

export const DEFAULT_DASHBOARD_URL = 'http://127.0.0.1:3030';

export interface AgentSettings {
  agentToken: string | undefined;
  dashboardUrl: string;
  machineId: string | undefined;
}

type Env = Record<string, string | undefined>;

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

export function parseAgentSettings(fileContents: string | undefined, env: Env): AgentSettings {
  let file: Record<string, unknown> = {};
  if (fileContents) {
    try {
      const parsed = JSON.parse(fileContents) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) file = parsed as Record<string, unknown>;
    } catch { /* unparsable: env and defaults only */ }
  }
  const pick = (envKey: string, fileKey: string) => str(env[envKey]) ?? str(file[fileKey]);
  return {
    agentToken: pick('AGENT_TOKEN', 'agentToken'),
    dashboardUrl: (pick('DASHBOARD_URL', 'dashboardUrl') ?? DEFAULT_DASHBOARD_URL).replace(/\/+$/, ''),
    machineId: pick('MACHINE_ID', 'machineId'),
  };
}

export function loadAgentSettings(env: Env = process.env): AgentSettings {
  let contents: string | undefined;
  try { contents = readFileSync(agentConfigPath(env), 'utf8'); } catch { /* no file */ }
  return parseAgentSettings(contents, env);
}

/** Why the agent cannot start with this token, or null when it can. Never echoes the token. */
export function agentTokenProblem(token: string | undefined): string | null {
  if (!token) return 'AGENT_TOKEN is not set, so the agent cannot authenticate the dashboard.';
  if (token.length < MIN_AGENT_TOKEN_LENGTH) {
    return `AGENT_TOKEN is ${token.length} characters; it must be at least ${MIN_AGENT_TOKEN_LENGTH}. ` +
      'Use the token that `node scripts/print-agent-token.mjs <machine-id>` prints for this machine (43 characters).';
  }
  return null;
}
