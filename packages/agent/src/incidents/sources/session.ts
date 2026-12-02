import type { Exec } from '../exec.js';

export interface ProcStart { pid: number; startedAt: number; command: string }

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// `ps -o lstart` under LC_ALL=C prints asctime in local time: "Thu Jan 15 12:18:20 2026".
export function parseLstart(s: string): number | null {
  const m = s.trim().match(/^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/);
  if (!m) return null;
  const month = MONTHS.indexOf(m[1]);
  if (month < 0) return null;
  return new Date(Number(m[6]), month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])).getTime();
}

export function parsePsLstart(output: string): ProcStart[] {
  const out: ProcStart[] = [];
  for (const raw of output.split('\n')) {
    const m = raw.match(/^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*\S)\s*$/);
    if (!m) continue;
    const startedAt = parseLstart(m[2]);
    if (startedAt == null) continue;
    out.push({ pid: Number(m[1]), startedAt, command: m[3] });
  }
  return out;
}

// pm2's daemon titles itself "PM2 v7.0.1: God Daemon (/Users/alice/.pm2)".
// Only a daemon for OUR PM2_HOME counts: another user's daemon doesn't mean
// `pm2 jlist` is safe for us (it would spawn our own).
export function findGodDaemon(procs: ProcStart[], pm2Home: string): ProcStart | undefined {
  const home = pm2Home.replace(/\/+$/, '');
  return procs.find(p => {
    const m = p.command.match(/PM2 v[\d.]+: God Daemon \((.+)\)$/);
    return !!m && m[1].replace(/\/+$/, '') === home;
  });
}

// The console session's loginwindow (macOS). A WindowServer crash or a logout
// starts a new one; a pm2 daemon older than it lives outside the GUI session.
export function findConsoleLogin(procs: ProcStart[]): ProcStart | undefined {
  return procs.find(p => /(?:^|\/)loginwindow\s+console$/.test(p.command));
}

export async function listProcStarts(exec: Exec, platform: NodeJS.Platform): Promise<ProcStart[]> {
  const argv = platform === 'linux'
    ? ['ps', '-eo', 'pid=,lstart=,command=', '-ww']
    : ['ps', '-axww', '-o', 'pid=,lstart=,command='];
  const r = await exec(argv, { timeoutMs: 5_000, maxOutputBytes: 8 * 1024 * 1024 });
  // A cut table loses the newest PIDs (the pm2 daemon, loginwindow): fail the
  // scan loudly (scanError) instead of silently seeing no pm2.
  if (r.truncated) throw new Error('ps output truncated at 8 MB');
  return r.code === 0 ? parsePsLstart(r.stdout) : [];
}

// Who is logged in at the console (macOS): /dev/console belongs to that user,
// and to root at the login window. A loginwindow process alone proves nothing —
// the same one can run through hours of login screen after a crash.
export async function consoleOwnerUid(exec: Exec): Promise<number | null> {
  const r = await exec(['stat', '-f', '%u', '/dev/console'], { timeoutMs: 3_000 });
  const text = r.stdout.trim();
  return r.code === 0 && /^\d+$/.test(text) ? Number(text) : null;
}
