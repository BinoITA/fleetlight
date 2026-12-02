import { dirname, join } from 'path';
import type { Exec } from '../exec.js';
import type { IncidentConfig } from '../config.js';

export interface Pm2App {
  name: string;
  pmId: number;
  pid: number | null;
  status: string;
  restarts: number;
  errLog?: string;
  outLog?: string;
  args: string[];
}

// `pm2 jlist` puts each app's whole environment in pm2_env (tokens included):
// only the fields below survive this function.
export function parsePm2Jlist(json: string): Pm2App[] {
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  const out: Pm2App[] = [];
  for (const p of parsed) {
    if (!p || typeof p !== 'object') continue;
    const o = p as Record<string, unknown>;
    if (typeof o.name !== 'string') continue;
    const env = (o.pm2_env && typeof o.pm2_env === 'object' ? o.pm2_env : {}) as Record<string, unknown>;
    const args = Array.isArray(env.args)
      ? env.args.filter((a): a is string => typeof a === 'string')
      : typeof env.args === 'string' ? env.args.split(/\s+/).filter(Boolean) : [];
    out.push({
      name: o.name,
      pmId: typeof o.pm_id === 'number' ? o.pm_id : -1,
      pid: typeof o.pid === 'number' && o.pid > 0 ? o.pid : null,
      status: typeof env.status === 'string' ? env.status : 'unknown',
      restarts: typeof env.restart_time === 'number' ? env.restart_time : 0,
      errLog: typeof env.pm_err_log_path === 'string' ? env.pm_err_log_path : undefined,
      outLog: typeof env.pm_out_log_path === 'string' ? env.pm_out_log_path : undefined,
      args,
    });
  }
  return out;
}

export function findPm2Bin(cfg: Pick<IncidentConfig, 'pm2Bin'>, home: string, exists: (p: string) => boolean): string | null {
  const candidates = [cfg.pm2Bin, join(home, 'node/bin/pm2'), '/opt/homebrew/bin/pm2', '/usr/local/bin/pm2', '/usr/bin/pm2'];
  return candidates.find((p): p is string => !!p && exists(p)) ?? null;
}

// pm2 is a node script: its own bin dir goes first on PATH so `node` resolves
// to the install pm2 came with (e.g. ~/node/bin), not whatever the unit has.
// The agent's own node comes next, for a pm2 installed under node_modules/.bin
// with node elsewhere (nvm): without it `#!/usr/bin/env node` fails.
export function pm2Env(bin: string, cfg: Pick<IncidentConfig, 'pm2Home'>): Record<string, string> {
  const env: Record<string, string> = { PATH: `${dirname(bin)}:${dirname(process.execPath)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin` };
  if (cfg.pm2Home) env.PM2_HOME = cfg.pm2Home;
  return env;
}

// Callers MUST check findGodDaemon first: any pm2 command spawns a daemon when
// none is running, and one spawned from the agent's LaunchDaemon context is
// exactly the stale-session failure.
export async function listPm2Apps(bin: string, cfg: Pick<IncidentConfig, 'pm2Home'>, exec: Exec): Promise<Pm2App[] | null> {
  // pm2_env carries each app's whole environment: real jlist output is large.
  const r = await exec([bin, 'jlist'], { timeoutMs: 15_000, env: pm2Env(bin, cfg), maxOutputBytes: 8 * 1024 * 1024 });
  if (r.truncated) throw new Error('pm2 jlist output truncated at 8 MB');
  if (r.code !== 0) return null;
  // pm2 can print warnings before the JSON array, and they start with "[PM2]"
  // too: take the first line from which the rest parses as an array.
  const lines = r.stdout.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trimStart().startsWith('[')) continue;
    const rest = lines.slice(i).join('\n');
    try {
      if (Array.isArray(JSON.parse(rest))) return parsePm2Jlist(rest);
    } catch { /* a warning line, keep looking */ }
  }
  return null;
}
