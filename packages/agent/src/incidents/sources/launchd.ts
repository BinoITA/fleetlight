import type { Exec } from '../exec.js';

export interface LaunchdJob {
  label: string;
  state: string;
  pid: number | null;
  runs: number | null;
  lastExitCode: string | null;
  stdoutPath?: string;
  stderrPath?: string;
  program?: string;
  arguments: string[];
  keepAlive: boolean;
}

// `launchctl print gui/<uid>/<label>`: depth-1 keys are "\tkey = value".
// Nested blocks ("arguments = {", "resource coalition = {", …) are indented
// one more tab and skipped, except the arguments list.
export function parseLaunchctlPrint(label: string, text: string): LaunchdJob {
  const top = new Map<string, string>();
  const args: string[] = [];
  let block: string | null = null;
  for (const line of text.split('\n')) {
    if (block !== null) {
      if (/^\t\}$/.test(line)) { block = null; continue; }
      if (block === 'arguments') {
        const a = line.match(/^\t\t(.*)$/);
        if (a) args.push(a[1]);
      }
      continue;
    }
    const open = line.match(/^\t([^\t].*?) = \{$/);
    if (open) { block = open[1]; continue; }
    const kv = line.match(/^\t([^\t].*?) = (.*)$/);
    if (kv && !top.has(kv[1])) top.set(kv[1], kv[2]);
  }
  const num = (k: string): number | null => {
    const v = top.get(k);
    return v !== undefined && /^\d+$/.test(v) ? Number(v) : null;
  };
  const props = (top.get('properties') ?? '').split('|').map(s => s.trim());
  return {
    label,
    state: top.get('state') ?? 'unknown',
    pid: num('pid'),
    runs: num('runs'),
    lastExitCode: top.get('last exit code') ?? null,
    stdoutPath: top.get('stdout path'),
    stderrPath: top.get('stderr path'),
    program: top.get('program'),
    arguments: args,
    keepAlive: props.includes('keepalive'),
  };
}

export function listLaunchAgentLabels(dir: string, readdir: (dir: string) => string[]): string[] {
  try {
    return readdir(dir).filter(f => f.endsWith('.plist')).map(f => f.slice(0, -'.plist'.length)).sort();
  } catch {
    return [];
  }
}

export async function readLaunchdJobs(uid: number, labels: string[], exec: Exec): Promise<LaunchdJob[]> {
  const out: LaunchdJob[] = [];
  for (const label of labels) {
    const r = await exec(['launchctl', 'print', `gui/${uid}/${label}`], { timeoutMs: 5_000 });
    if (r.code !== 0) continue; // not loaded in this session
    out.push(parseLaunchctlPrint(label, r.stdout));
  }
  return out;
}

// e.g. com.example.pm2-servers runs `pm2 startOrReload …` at login.
export function findPm2LaunchAgentLabel(jobs: LaunchdJob[]): string | null {
  const hit = jobs.find(j => /\bpm2\b/.test([j.program ?? '', ...j.arguments].join(' ')));
  return hit ? hit.label : null;
}
