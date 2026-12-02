// Shared process-table helpers: one `ps` snapshot shape + the supervisor
// classification walk. Used by the model-instance detector
// (backends/instances.ts) and the network-service scan (networkScan.ts).

import { execFile } from 'child_process';
import { promisify } from 'util';
import type { InstanceSupervisor } from '@fleetlight/shared';

const execFileAsync = promisify(execFile);

export const PS_TIMEOUT_MS = 3000;

export interface ProcEntry {
  pid: number;
  ppid: number;
  cmdline: string;
}

// Classify what keeps a server process alive by walking its parent chain.
// Signals, most-specific first at each hop:
//   pm2's God Daemon rewrites its process title to "PM2 vX: God Daemon (...)"
//   screen's server process is "SCREEN" (macOS/Linux); tmux server is "tmux"
//   systemd covers both pid-1 services and `systemd --user` managers
//   a shell/sshd ancestor means a human started it in a session ('manual')
// Reaching init without any of those: launchd (darwin) / systemd (linux) —
// which is also where orphans land, so init-parented is a best-effort label,
// not proof of a real daemon.
export function classifySupervisor(pid: number, byPid: Map<number, ProcEntry>): InstanceSupervisor | undefined {
  let current = byPid.get(pid);
  if (!current) return undefined;
  // Shells don't terminate the walk — screen/tmux/pm2 all interpose a shell
  // between themselves and the server, so returning 'manual' at the first
  // zsh would misclassify every one of them. Remember the shell and keep
  // climbing; 'manual' is the verdict only when the chain tops out at
  // session infrastructure (sshd, a terminal app) or at init with a shell seen.
  let sawShell = false;
  for (let hops = 0; hops < 20; hops++) {
    if (current.ppid <= 1 || current.ppid === current.pid) {
      if (sawShell) return 'manual';
      return process.platform === 'darwin' ? 'launchd' : 'systemd';
    }
    const parent = byPid.get(current.ppid);
    if (!parent) return sawShell ? 'manual' : undefined; // raced an exit mid-snapshot
    const cmd = parent.cmdline;
    if (/\bPM2\b|(?:^|\/)pm2(?:\s|$)/.test(cmd)) return 'pm2';
    if (/^SCREEN\b|(?:^|\/)SCREEN(?:\s|$)|(?:^|\/)screen(?:\s|$)/.test(cmd)) return 'screen';
    if (/(?:^|\/)tmux(?::|\s|$)/.test(cmd)) return 'tmux';
    // Session infrastructure ends the walk: anything above sshd or a terminal
    // emulator is not this process's supervisor. `login` is deliberately NOT
    // a terminator: macOS screen interposes `login -pflq user …` between
    // SCREEN and the window process, so treating login as interactive origin
    // would misclassify every screen-launched server as 'manual'. It counts
    // as shell-ish evidence instead, and the walk continues to whatever sits
    // above it (SCREEN → 'screen'; Terminal.app → 'manual').
    if (/(?:^|\/)sshd(?::|\s|$)/.test(cmd)) return 'manual';
    if (/(?:Terminal|iTerm2?|kitty|Alacritty|WezTerm|Warp|Ghostty)\.app\//.test(cmd)) return 'manual';
    if (/(?:^|\/)systemd(?:\s|$)/.test(cmd)) return 'systemd';
    if (/(?:^|\/|-)(?:zsh|bash|sh|fish|dash|login)(?:\s|$)/.test(cmd)) sawShell = true;
    current = parent;
  }
  return sawShell ? 'manual' : undefined;
}

// Throws on ps exec failure — callers catch and decide the fallback (the
// model detector reuses its last good scan; the network scan degrades to
// supervisor-less rows). Zero *matches* is a normal empty return, not an error.
export async function listProcesses(): Promise<ProcEntry[]> {
  const args = process.platform === 'linux'
    ? ['-eo', 'pid,ppid,command', '-ww']
    : ['-axww', '-o', 'pid,ppid,command'];
  const { stdout } = await execFileAsync('ps', args, {
    timeout: PS_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
  });
  const output = stdout;
  const out: ProcEntry[] = [];
  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    // pid ppid command…
    const m = line.match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    out.push({ pid: parseInt(m[1], 10), ppid: parseInt(m[2], 10), cmdline: m[3] });
  }
  return out;
}

export function redactSecrets(cmd: string): string {
  return cmd
    .replace(/(--api[-_]?key[=\s]+)\S+/gi, '$1[REDACTED]')
    .replace(/(--token[=\s]+)\S+/gi, '$1[REDACTED]')
    .replace(/(--auth[=\s]+)\S+/gi, '$1[REDACTED]')
    .replace(/(--password[=\s]+)\S+/gi, '$1[REDACTED]')
    .replace(/(password=)\S+/gi, '$1[REDACTED]')
    // Inline env assignments such as AGENT_TOKEN=…, FLEET_SECRET=…, *_API_KEY=….
    .replace(/(\b(?:[A-Z][A-Z0-9_]*_)?(?:TOKEN|SECRET|API_KEY|PASSWORD)=)\S+/g, '$1[REDACTED]')
    .replace(/(HF_TOKEN=)\S+/g, '$1[REDACTED]')
    .replace(/(HUGGING_FACE_HUB_TOKEN=)\S+/g, '$1[REDACTED]')
    .replace(/(OPENAI_API_KEY=)\S+/g, '$1[REDACTED]');
}

export function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + '…';
}
