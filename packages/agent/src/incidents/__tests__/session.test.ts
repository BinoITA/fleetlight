import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { parseLstart, parsePsLstart, findGodDaemon, findConsoleLogin, listProcStarts, consoleOwnerUid } from '../sources/session.js';
import type { Exec } from '../exec.js';

const fixture = readFileSync(new URL('./fixtures/ps-lstart.txt', import.meta.url), 'utf8');

describe('ps lstart parsing', () => {
  it('parses asctime as local time', () => {
    expect(parseLstart('Thu Jan 15 12:18:20 2026')).toBe(new Date(2026, 0, 15, 12, 18, 20).getTime());
  });

  it('finds the pm2 God daemon and the console loginwindow on mac-studio', () => {
    const procs = parsePsLstart(fixture);
    expect(findGodDaemon(procs, '/Users/alice/.pm2')?.startedAt).toBe(new Date(2026, 0, 12, 9, 12, 44).getTime());
    expect(findConsoleLogin(procs)?.startedAt).toBe(new Date(2026, 0, 12, 3, 40, 11).getTime());
  });

  it('ignores a God daemon that belongs to another PM2_HOME', () => {
    expect(findGodDaemon(parsePsLstart(fixture), '/Users/bob/.pm2')).toBeUndefined();
  });

  it('skips localized lines instead of mis-parsing them', () => {
    // A host with a non-English locale — runCommand forces LC_ALL=C, but never trust it.
    expect(parsePsLstart('      1 Sam Mai  9 18:53:58 2026 /sbin/init splash\n')).toEqual([]);
  });

  it('asks ps for the whole table and refuses a truncated one', async () => {
    let cap = 0;
    const ok: Exec = async (_argv, opts) => { cap = opts?.maxOutputBytes ?? 0; return { code: 0, stdout: fixture, stderr: '', timedOut: false, truncated: false, durationMs: 1 }; };
    expect((await listProcStarts(ok, 'darwin')).length).toBe(2);
    expect(cap).toBeGreaterThanOrEqual(8 * 1024 * 1024);
    const cut: Exec = async () => ({ code: 0, stdout: fixture, stderr: '', timedOut: false, truncated: true, durationMs: 1 });
    await expect(listProcStarts(cut, 'darwin')).rejects.toThrow(/truncated/);
  });

  it('reads who owns /dev/console (root at the login window)', async () => {
    const say = (stdout: string, code = 0): Exec => async argv => {
      expect(argv).toEqual(['stat', '-f', '%u', '/dev/console']);
      return { code, stdout, stderr: '', timedOut: false, durationMs: 1 };
    };
    expect(await consoleOwnerUid(say('501\n'))).toBe(501);
    expect(await consoleOwnerUid(say('0\n'))).toBe(0);
    expect(await consoleOwnerUid(say('', 1))).toBeNull();
  });
});

