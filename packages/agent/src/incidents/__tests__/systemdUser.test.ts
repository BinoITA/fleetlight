import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { parseSystemctlShow, listUserUnitFiles, systemdUserEnv, readUserUnits } from '../sources/systemdUser.js';
import type { Exec } from '../exec.js';

const fixture = readFileSync(new URL('./fixtures/systemctl-show-user-units.txt', import.meta.url), 'utf8');

describe('systemctl --user show', () => {
  it('parses the gpu-box-1 user units', () => {
    const units = parseSystemctlShow(fixture);
    expect(units.map(u => u.id)).toEqual(['vllm-mistral.service', 'llama-server.service', 'invoice-extractor.service']);
    expect(units[0]).toMatchObject({ activeState: 'inactive', subState: 'dead', unitFileState: 'enabled', restart: 'always', mainPid: null, nRestarts: 0 });
    expect(units[1]).toMatchObject({ activeState: 'active', mainPid: 1488201 });
    expect(units[2].execMainStatus).toBe(9);
    expect(units[2].stateChangeAt).toBe(1769429683 * 1000);
  });

  it('also reads the human timestamp form', () => {
    const [u] = parseSystemctlShow('Id=a.service\nActiveState=failed\nStateChangeTimestamp=Mon 2026-01-26 10:44:29 UTC\n');
    expect(u.stateChangeAt).toBe(new Date(2026, 0, 26, 10, 44, 29).getTime());
  });

  it('lists only *.service files', () => {
    const files = ['invoice-extractor.service', 'vllm-mistral.service.bak', 'default.target.wants', 'llama-server.service'];
    expect(listUserUnitFiles('/x', () => files)).toEqual(['invoice-extractor.service', 'llama-server.service']);
  });

  it('supplies the user bus when the agent runs as a system unit', () => {
    expect(systemdUserEnv(1000, {})).toEqual({ XDG_RUNTIME_DIR: '/run/user/1000', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' });
    expect(systemdUserEnv(1000, { XDG_RUNTIME_DIR: '/run/user/1000', DBUS_SESSION_BUS_ADDRESS: 'x' })).toEqual({});
  });

  it('retries without --timestamp=unix on an older systemd', async () => {
    const calls: string[][] = [];
    const exec: Exec = async argv => {
      calls.push(argv);
      return argv.includes('--timestamp=unix')
        ? { code: 1, stdout: '', stderr: 'unrecognized option', timedOut: false, durationMs: 1 }
        : { code: 0, stdout: fixture, stderr: '', timedOut: false, durationMs: 1 };
    };
    expect((await readUserUnits(['a.service'], 1000, exec)).length).toBe(3);
    expect(calls).toHaveLength(2);
  });

  it('does nothing without units', async () => {
    const exec: Exec = async () => { throw new Error('must not run'); };
    expect(await readUserUnits([], 1000, exec)).toEqual([]);
  });
});
