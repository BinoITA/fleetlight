import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  // Output hit maxOutputBytes and was cut: parsers must not trust it.
  truncated?: boolean;
  error?: string;
  durationMs: number;
}

export interface ExecOptions {
  timeoutMs?: number;
  stdin?: string;
  env?: Record<string, string>;
  // New session (setsid): the command survives the agent exiting mid-run.
  detached?: boolean;
  // Per stream. `ps -ax` on a busy Mac is well over the 64 KB default, and
  // it lists PIDs ascending, so a cut drops exactly the newest processes.
  maxOutputBytes?: number;
}

export type Exec = (argv: string[], opts?: ExecOptions) => Promise<ExecResult>;

const DEFAULT_MAX_OUTPUT = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

// No shell: argv goes straight to spawn. The parsers read English output
// (ps lstart, systemctl timestamps) and a host's interactive locale may not be
// English (localized day and month names), so every command runs with
// LC_ALL=C unless the caller overrides it.
export const runCommand: Exec = (argv, opts = {}) => new Promise(resolve => {
  const start = Date.now();
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let truncated = false;
  let settled = false;
  const max = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
  let timer: NodeJS.Timeout | undefined;
  const finish = (code: number | null, error?: string) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    resolve({ code, stdout, stderr, timedOut, truncated, ...(error ? { error } : {}), durationMs: Date.now() - start });
  };
  if (argv.length === 0) { finish(null, 'empty argv'); return; }

  // launchd units often set PATH without /usr/sbin:/sbin (a typical agent
  // plist: node, homebrew, /usr/bin, /bin), where lsof lives.
  const env: Record<string, string | undefined> = { ...process.env, LC_ALL: 'C', LANG: 'C', ...opts.env };
  const path = (env.PATH ?? '/usr/bin:/bin').split(':');
  for (const dir of ['/usr/sbin', '/sbin']) if (!path.includes(dir)) path.push(dir);
  env.PATH = path.join(':');
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(argv[0], argv.slice(1), {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: opts.detached ?? false,
    });
  } catch (err) {
    finish(null, (err as Error).message);
    return;
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  timer = setTimeout(() => {
    timedOut = true;
    // Detached steps run in their own process group: kill all of it.
    try { if (opts.detached && child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { /* already gone */ }
    // 'close' waits for every holder of the pipes; a root child (sudo) or a
    // backgrounded grandchild can outlive SIGKILL. Don't wait for it forever:
    // a stuck promise would keep the fix runner busy and freeze all scans.
    setTimeout(() => finish(null, `timed out after ${timeoutMs} ms; the process did not exit`), 2_000).unref();
  }, timeoutMs);
  const append = (cur: string, chunk: Buffer): string => {
    if (cur.length >= max) { truncated = true; return cur; }
    const next = cur + chunk.toString();
    if (next.length > max) { truncated = true; return next.slice(0, max); }
    return next;
  };
  child.stdout.on('data', chunk => { stdout = append(stdout, chunk); });
  child.stderr.on('data', chunk => { stderr = append(stderr, chunk); });
  child.on('error', err => finish(null, err.message));
  child.on('close', code => finish(code));
  child.stdin.on('error', () => { /* EPIPE when the command doesn't read stdin */ });
  if (opts.stdin !== undefined) child.stdin.write(opts.stdin);
  child.stdin.end();
});
