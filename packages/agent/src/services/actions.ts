import { spawn } from 'child_process';
import type { ActionRequest, ActionResult, ServiceAction, DockerAction } from '@fleetlight/shared';
import { getDockerPath } from './docker.js';

const DEFAULT_TIMEOUT_MS = 60_000;

export async function execAction(req: ActionRequest): Promise<ActionResult> {
  const start = Date.now();

  try {
    if (req.kind === 'service') {
      return await execServiceAction(req);
    }
    if (req.kind === 'docker') {
      return await execDockerAction(req);
    }
    return { ok: false, error: 'Unknown action kind', durationMs: Date.now() - start };
  } catch (err) {
    return {
      ok: false,
      error: (err as Error).message,
      durationMs: Date.now() - start,
    };
  }
}

async function execServiceAction(req: ActionRequest): Promise<ActionResult> {
  const action = req.action as ServiceAction;

  if (process.platform === 'linux') {
    return execSystemd(req.target, action, req.password);
  }
  if (process.platform === 'darwin') {
    return execLaunchd(req.target, action, req.scope || 'user', req.password);
  }

  return {
    ok: false,
    error: `Unsupported platform: ${process.platform}`,
    durationMs: 0,
  };
}

async function execSystemd(
  unit: string,
  action: ServiceAction,
  password?: string,
): Promise<ActionResult> {
  if (!isValidUnitName(unit)) {
    return { ok: false, error: 'Invalid service name', durationMs: 0 };
  }

  // systemctl actions always need sudo
  return runWithSudo(['systemctl', action, unit], password);
}

async function execLaunchd(
  label: string,
  action: ServiceAction,
  scope: 'system' | 'user',
  password?: string,
): Promise<ActionResult> {
  if (!isValidLabelName(label)) {
    return { ok: false, error: 'Invalid service label', durationMs: 0 };
  }

  const domain = scope === 'system' ? 'system' : `gui/${process.getuid?.() ?? 501}`;

  let args: string[];
  switch (action) {
    case 'start':
      args = ['launchctl', 'kickstart', `${domain}/${label}`];
      break;
    case 'stop':
      args = ['launchctl', 'kill', 'SIGTERM', `${domain}/${label}`];
      break;
    case 'restart':
      args = ['launchctl', 'kickstart', '-k', `${domain}/${label}`];
      break;
    default:
      return { ok: false, error: `Unsupported action: ${action}`, durationMs: 0 };
  }

  if (scope === 'system') {
    return runWithSudo(args, password);
  }
  return run(args[0], args.slice(1));
}

async function execDockerAction(req: ActionRequest): Promise<ActionResult> {
  const dockerPath = await getDockerPath();
  if (!dockerPath) {
    return { ok: false, error: 'Docker not available on this machine', durationMs: 0 };
  }

  const action = req.action as DockerAction;
  const target = req.target;

  if (!isValidDockerTarget(target)) {
    return { ok: false, error: 'Invalid target', durationMs: 0 };
  }

  switch (action) {
    case 'start':
      return run(dockerPath, ['start', target]);
    case 'stop':
      return run(dockerPath, ['stop', target]);
    case 'restart':
      return run(dockerPath, ['restart', target]);
    default:
      return { ok: false, error: `Unsupported action: ${action}`, durationMs: 0 };
  }
}

interface RunOptions {
  timeoutMs?: number;
  stdin?: string;
}

function run(command: string, args: string[], opts: RunOptions = {}): Promise<ActionResult> {
  return new Promise(resolve => {
    const start = Date.now();
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });

    if (opts.stdin) {
      child.stdin.write(opts.stdin);
      child.stdin.end();
    } else {
      child.stdin.end();
    }

    child.on('error', err => {
      clearTimeout(timer);
      resolve({
        ok: false,
        error: err.message,
        durationMs: Date.now() - start,
      });
    });

    child.on('close', code => {
      clearTimeout(timer);
      const ok = code === 0;
      resolve({
        ok,
        output: stdout.trim() || undefined,
        error: ok ? undefined : (stderr.trim() || `Exited with code ${code}`),
        durationMs: Date.now() - start,
        needsPassword: !ok && /password|sudo/i.test(stderr),
      });
    });
  });
}

async function runWithSudo(args: string[], password?: string): Promise<ActionResult> {
  if (!password) {
    return {
      ok: false,
      error: 'Password required for this action',
      durationMs: 0,
      needsPassword: true,
    };
  }

  // sudo -S reads password from stdin. -p '' suppresses prompt text.
  return run('sudo', ['-S', '-p', '', ...args], { stdin: password + '\n' });
}

// Input validation: prevent shell injection via argument values.
// We use execFile/spawn which don't use a shell, but we still sanitize names
// to avoid passing garbage to systemctl/docker.

function isValidUnitName(s: string): boolean {
  return /^[A-Za-z0-9@._-]{1,255}$/.test(s);
}

function isValidLabelName(s: string): boolean {
  return /^[A-Za-z0-9._-]{1,255}$/.test(s);
}

function isValidDockerTarget(s: string): boolean {
  // Container IDs (short or long), names, or image names like repo:tag
  return /^[A-Za-z0-9][A-Za-z0-9_./:@-]{0,253}$/.test(s);
}

