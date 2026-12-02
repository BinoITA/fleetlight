import { spawn, execFile, execFileSync } from 'child_process';
import { promisify } from 'util';
import type { ChildProcess } from 'child_process';
import { getDockerPath } from './docker.js';

const execFileAsync = promisify(execFile);

interface LogOptions {
  tail?: number;
  follow?: boolean;
}

interface StaticLogResult {
  lines: string[];
}

// Validate inputs reusing patterns from actions.ts
function isValidContainerId(s: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_./:@-]{0,253}$/.test(s);
}

function isValidServiceName(s: string): boolean {
  return /^[A-Za-z0-9@._-]{1,255}$/.test(s);
}

// ========================
// Docker container logs
// ========================

export async function getContainerLogsStatic(
  containerId: string,
  tail = 200,
): Promise<StaticLogResult> {
  if (!isValidContainerId(containerId)) {
    return { lines: ['Error: Invalid container ID'] };
  }

  const dockerPath = await getDockerPath();
  if (!dockerPath) {
    return { lines: ['Error: Docker not available'] };
  }

  try {
    const { stdout, stderr } = await execFileAsync(
      dockerPath,
      ['logs', '--tail', String(tail), '--timestamps', containerId],
      { timeout: 10000, maxBuffer: 10 * 1024 * 1024 },
    );
    // Docker logs sends stdout and stderr separately
    const combined = (stdout + stderr).trim();
    return { lines: combined ? combined.split('\n') : [] };
  } catch (err) {
    return { lines: [`Error: ${(err as Error).message}`] };
  }
}

export function getContainerLogsStream(containerId: string, tail = 50): ChildProcess | null {
  if (!isValidContainerId(containerId)) return null;

  // We can't await getDockerPath() here synchronously.
  // The caller must resolve dockerPath and pass it, or we use a sync fallback.
  // For simplicity, try common paths directly.
  const dockerPath = findDockerSync();
  if (!dockerPath) return null;

  return spawn(dockerPath, ['logs', '--follow', '--tail', String(tail), '--timestamps', containerId], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

// ========================
// Service logs (systemd / launchd)
// ========================

export async function getServiceLogsStatic(
  serviceName: string,
  tail = 200,
): Promise<StaticLogResult> {
  if (!isValidServiceName(serviceName)) {
    return { lines: ['Error: Invalid service name'] };
  }

  if (process.platform === 'linux') {
    return getJournalctlLogs(serviceName, tail);
  }
  if (process.platform === 'darwin') {
    return getMacServiceLogs(serviceName, tail);
  }
  return { lines: ['Error: Unsupported platform'] };
}

export function getServiceLogsStream(serviceName: string, tail = 50): ChildProcess | null {
  if (!isValidServiceName(serviceName)) return null;

  if (process.platform === 'linux') {
    return spawn('journalctl', ['-u', serviceName, '-n', String(tail), '--follow', '--no-pager', '-o', 'short'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  if (process.platform === 'darwin') {
    return spawn('log', ['stream', '--predicate', `processImagePath CONTAINS "${serviceName}"`, '--style', 'compact'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  return null;
}

async function getJournalctlLogs(serviceName: string, tail: number): Promise<StaticLogResult> {
  try {
    const { stdout } = await execFileAsync(
      'journalctl',
      ['-u', serviceName, '-n', String(tail), '--no-pager', '-o', 'short'],
      { timeout: 10000, maxBuffer: 10 * 1024 * 1024 },
    );
    return { lines: stdout.trim() ? stdout.trim().split('\n') : [] };
  } catch (err) {
    return { lines: [`Error: ${(err as Error).message}`] };
  }
}

async function getMacServiceLogs(serviceName: string, tail: number): Promise<StaticLogResult> {
  try {
    const { stdout } = await execFileAsync(
      'log',
      ['show', '--predicate', `processImagePath CONTAINS "${serviceName}"`, '--last', '5m', '--style', 'compact'],
      { timeout: 10000, maxBuffer: 10 * 1024 * 1024 },
    );
    const lines = stdout.trim() ? stdout.trim().split('\n') : [];
    if (lines.length === 0) {
      // Most non-system services aren't queryable via `log show` without sudo —
      // give the user a clear hint instead of a silently empty pane.
      return { lines: [
        '(no log output)',
        'Note: macOS `log show` requires sudo to read most user-process logs.',
        'For sudo-less logs, configure the service with a stdout/stderr file and tail it directly.',
      ] };
    }
    return { lines: lines.slice(-tail) };
  } catch (err) {
    return { lines: [`Error: ${(err as Error).message}`] };
  }
}

// Synchronous docker path finder (for stream functions that can't await).
// execFileSync is imported: the agent is an ES module, where `require` does
// not exist (the ReferenceError used to be swallowed below, so follow-mode
// container logs never started).
function findDockerSync(): string | null {
  const candidates = ['docker', '/usr/local/bin/docker', '/opt/homebrew/bin/docker'];
  for (const c of candidates) {
    try {
      execFileSync(c, ['--version'], { timeout: 2000, stdio: 'ignore' });
      return c;
    } catch { /* try next */ }
  }
  return null;
}
