import { describe, it, expect } from 'vitest';
import { FixRunner } from '../runner.js';
import type { Exec, ExecOptions } from '../exec.js';
import type { Recipe } from '../recipes.js';

const recipe = (over: Partial<Recipe> = {}): Recipe => ({
  fixId: 'restart',
  steps: [
    { label: 'one', argv: ['sudo', '-S', '-p', '', 'sh', '-c', 'systemctl stop demo; systemctl start demo'], timeoutMs: 1000, password: true, detached: true },
    { label: 'two', argv: ['/bin/true'], timeoutMs: 1000 },
  ],
  verify: { kind: 'none' },
  touchesModels: false,
  needsPassword: true,
  ...over,
});

function recorder(codes: number[] = []) {
  const calls: Array<{ argv: string[]; opts?: ExecOptions }> = [];
  const exec: Exec = async (argv, opts) => {
    calls.push({ argv, opts });
    const code = codes[calls.length - 1] ?? 0;
    return { code, stdout: `echo ${opts?.stdin ?? ''}`, stderr: code ? 'failed' : '', timedOut: false, durationMs: 5 };
  };
  return { calls, exec };
}

describe('FixRunner', () => {
  it('runs every step, sends the password on stdin only, redacts it, then verifies', async () => {
    const { calls, exec } = recorder();
    const runner = new FixRunner(exec, async () => ({ ok: true, details: ['service back'] }));
    const started = runner.start({ incidentKey: 'crash-loop:systemd:demo', recipe: recipe(), password: 'hunter2', requestedBy: '10.0.0.110' });
    if ('error' in started) throw new Error('busy');
    expect(started.run.status).toBe('running');
    expect(runner.busy).toBe(true);
    const run = await started.done;
    expect(run.status).toBe('succeeded');
    expect(run.verify).toEqual({ ok: true, details: ['service back'] });
    expect(calls[0].opts).toMatchObject({ stdin: 'hunter2\n', detached: true });
    expect(calls[1].opts?.stdin).toBeUndefined();
    expect(JSON.stringify(run)).not.toContain('hunter2');
    expect(run.steps[0].command).toBe("sudo sh -c 'systemctl stop demo; systemctl start demo'");
    expect(runner.busy).toBe(false);
  });

  it('stops at the first failing step', async () => {
    const { calls, exec } = recorder([1]);
    const runner = new FixRunner(exec, async () => ({ ok: true, details: [] }));
    const s = runner.start({ incidentKey: 'k', recipe: recipe(), password: 'x' });
    if ('error' in s) throw new Error('busy');
    const run = await s.done;
    expect(run.status).toBe('failed');
    expect(calls).toHaveLength(1);
    expect(run.steps[1].ok).toBeNull();
    expect(run.verify).toBeUndefined();
  });

  it('reports a failed verification', async () => {
    const { exec } = recorder();
    const runner = new FixRunner(exec, async () => ({ ok: false, details: [':8090 chat → HTTP 500'] }));
    const s = runner.start({ incidentKey: 'k', recipe: recipe({ needsPassword: false, steps: [{ label: 'x', argv: ['/bin/true'], timeoutMs: 1 }] }) });
    if ('error' in s) throw new Error('busy');
    expect((await s.done).status).toBe('verify-failed');
  });

  it('refuses a second fix while one runs', async () => {
    let release: () => void = () => {};
    const exec: Exec = () => new Promise(r => { release = () => r({ code: 0, stdout: '', stderr: '', timedOut: false, durationMs: 1 }); });
    const runner = new FixRunner(exec, async () => ({ ok: true, details: [] }));
    const first = runner.start({ incidentKey: 'a', recipe: recipe({ steps: [{ label: 'x', argv: ['x'], timeoutMs: 1 }] }) });
    expect(runner.start({ incidentKey: 'b', recipe: recipe() })).toEqual({ error: 'busy' });
    release();
    if (!('error' in first)) await first.done;
    expect(runner.busy).toBe(false);
  });

  it('calls onFinish and lists runs newest first', async () => {
    const { exec } = recorder();
    const runner = new FixRunner(exec, async () => ({ ok: true, details: [] }));
    const finished: string[] = [];
    for (const key of ['a', 'b']) {
      const s = runner.start({ incidentKey: key, recipe: recipe({ steps: [] }), onFinish: run => finished.push(run.incidentKey) });
      if (!('error' in s)) await s.done;
    }
    expect(finished).toEqual(['a', 'b']);
    expect(runner.list().map(r => r.incidentKey)).toEqual(['b', 'a']);
    expect(runner.get(runner.list()[0].runId)?.incidentKey).toBe('b');
  });

  it('strips terminal colour codes from step output (pm2 prints them)', async () => {
    const exec: Exec = async () => ({ code: 0, stdout: '\x1b[32m[PM2] \x1b[39mApplying action stopProcessId on app [porty]', stderr: '', timedOut: false, durationMs: 1 });
    const runner = new FixRunner(exec, async () => ({ ok: true, details: [] }));
    const s = runner.start({ incidentKey: 'k', recipe: recipe({ needsPassword: false, steps: [{ label: 'x', argv: ['pm2'], timeoutMs: 1 }] }) });
    if ('error' in s) throw new Error('busy');
    expect((await s.done).steps[0].output).toBe('[PM2] Applying action stopProcessId on app [porty]');
  });

  it('turns a verifier exception into a failed run', async () => {
    const { exec } = recorder();
    const runner = new FixRunner(exec, async () => { throw new Error('boom'); });
    const s = runner.start({ incidentKey: 'k', recipe: recipe({ steps: [] }) });
    if ('error' in s) throw new Error('busy');
    const run = await s.done;
    expect(run.status).toBe('failed');
    expect(run.verify?.details).toEqual(['boom']);
  });
});
