import { describe, it, expect } from 'vitest';
import { runCommand } from '../exec.js';

describe('runCommand', () => {
  it('captures stdout and the exit code', async () => {
    const r = await runCommand(['/bin/sh', '-c', 'echo hello; exit 3']);
    expect(r.stdout.trim()).toBe('hello');
    expect(r.code).toBe(3);
    expect(r.timedOut).toBe(false);
  });

  it('feeds stdin', async () => {
    const r = await runCommand(['/bin/cat'], { stdin: 'secret\n' });
    expect(r.stdout).toBe('secret\n');
  });

  it('forces the C locale so parsers see English output', async () => {
    const r = await runCommand(['/bin/sh', '-c', 'echo "$LC_ALL/$LANG"']);
    expect(r.stdout.trim()).toBe('C/C');
  });

  it('lets the caller add env vars', async () => {
    const r = await runCommand(['/bin/sh', '-c', 'echo "$PM2_HOME"'], { env: { PM2_HOME: '/tmp/x' } });
    expect(r.stdout.trim()).toBe('/tmp/x');
  });

  it('kills a command that runs past its timeout', async () => {
    const r = await runCommand(['/bin/sleep', '5'], { timeoutMs: 150 });
    expect(r.timedOut).toBe(true);
    expect(r.durationMs).toBeLessThan(3000);
  });

  it('reports a missing binary instead of throwing', async () => {
    const r = await runCommand(['/nonexistent/binary-xyz']);
    expect(r.code).toBeNull();
    expect(r.error).toMatch(/ENOENT/);
  });

  it('caps output at 64 KB by default and says so', async () => {
    const r = await runCommand(['/bin/sh', '-c', 'head -c 200000 /dev/zero | tr "\\0" a']);
    expect(r.stdout.length).toBe(64 * 1024);
    expect(r.truncated).toBe(true);
  });

  it('takes a larger cap per call (ps on a busy Mac exceeds 64 KB)', async () => {
    const r = await runCommand(['/bin/sh', '-c', 'head -c 200000 /dev/zero | tr "\\0" a'], { maxOutputBytes: 1024 * 1024 });
    expect(r.stdout.length).toBe(200000);
    expect(r.truncated).toBe(false);
  });

  it('returns soon after a timeout even when a child keeps the pipes open', async () => {
    // sudo (root) can't be SIGKILLed by the agent; a backgrounded child holds stdout.
    const r = await runCommand(['/bin/sh', '-c', 'sleep 4 & sleep 4'], { timeoutMs: 150 });
    expect(r.timedOut).toBe(true);
    expect(r.durationMs).toBeLessThan(3_500);
  });

  it('keeps /usr/sbin and /sbin on PATH (launchd units often leave them out; lsof lives there)', async () => {
    const r = await runCommand(['/bin/sh', '-c', 'echo "$PATH"'], { env: { PATH: '/usr/bin:/bin' } });
    expect(r.stdout.trim().split(':')).toEqual(expect.arrayContaining(['/usr/bin', '/bin', '/usr/sbin', '/sbin']));
  });
});

