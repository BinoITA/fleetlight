import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { dirname } from 'path';
import { parsePm2Jlist, findPm2Bin, pm2Env, listPm2Apps } from '../sources/pm2.js';
import type { Exec } from '../exec.js';

const fixture = readFileSync(new URL('./fixtures/pm2-jlist.json', import.meta.url), 'utf8');

describe('pm2 jlist', () => {
  it('parses a pm2-managed Mac fleet', () => {
    const apps = parsePm2Jlist(fixture);
    expect(apps.map(a => a.name)).toEqual(['llama-3.1-8b', 'mistral-7b', 'gemma-2-9b', 'phi-3.5-mini', 'nomic-embed', 'invoice-extractor', 'support-bot']);
    const first = apps[0];
    expect(first.status).toBe('online');
    expect(first.restarts).toBe(412);
    expect(first.errLog).toBe('/Users/alice/model-servers/logs/llama-3.1-8b-err.log');
    expect(first.args).toContain('--port');
  });

  it('never keeps the app environment', () => {
    const withSecret = JSON.stringify([{ name: 'x', pm_id: 0, pid: 5, pm2_env: { status: 'online', restart_time: 0, HF_TOKEN: 'hf_secret', env: { OPENAI_API_KEY: 'sk-1' } } }]);
    const out = JSON.stringify(parsePm2Jlist(withSecret));
    expect(out).not.toContain('hf_secret');
    expect(out).not.toContain('sk-1');
  });

  it('returns [] for junk', () => {
    expect(parsePm2Jlist('not json')).toEqual([]);
    expect(parsePm2Jlist('{}')).toEqual([]);
  });

  it('finds pm2 in the configured path first, then ~/node/bin', () => {
    const exists = (p: string) => p === '/Users/alice/node/bin/pm2';
    expect(findPm2Bin({}, '/Users/alice', exists)).toBe('/Users/alice/node/bin/pm2');
    expect(findPm2Bin({ pm2Bin: '/opt/x/pm2' }, '/Users/alice', p => p === '/opt/x/pm2')).toBe('/opt/x/pm2');
    expect(findPm2Bin({}, '/Users/x', () => false)).toBeNull();
  });

  it('puts pm2\'s own node first on PATH', () => {
    const env = pm2Env('/Users/alice/node/bin/pm2', { pm2Home: '/Users/alice/.pm2' });
    expect(env.PATH.split(':')[0]).toBe('/Users/alice/node/bin');
    expect(env.PM2_HOME).toBe('/Users/alice/.pm2');
  });

  it("keeps the agent's own node on PATH when node isn't next to pm2 (npm-installed pm2, nvm node)", () => {
    const env = pm2Env('/opt/x/node_modules/.bin/pm2', {});
    expect(env.PATH.split(':')).toContain(dirname(process.execPath));
  });

  it('reads jlist even with warnings before the JSON, and null on failure', async () => {
    const ok: Exec = async () => ({ code: 0, stdout: `[PM2] warning: something\n${fixture}`, stderr: '', timedOut: false, durationMs: 1 });
    expect((await listPm2Apps('/x/pm2', {}, ok))?.length).toBe(7);
    const bad: Exec = async () => ({ code: 1, stdout: '', stderr: 'boom', timedOut: false, durationMs: 1 });
    expect(await listPm2Apps('/x/pm2', {}, bad)).toBeNull();
  });

  it('reads the whole jlist (real pm2_env is large) and refuses a truncated one', async () => {
    let cap = 0;
    const ok: Exec = async (_argv, opts) => { cap = opts?.maxOutputBytes ?? 0; return { code: 0, stdout: fixture, stderr: '', timedOut: false, durationMs: 1 }; };
    expect((await listPm2Apps('/x/pm2', {}, ok))?.length).toBe(7);
    expect(cap).toBeGreaterThanOrEqual(8 * 1024 * 1024);
    const cut: Exec = async () => ({ code: 0, stdout: fixture.slice(0, 500), stderr: '', timedOut: false, truncated: true, durationMs: 1 });
    await expect(listPm2Apps('/x/pm2', {}, cut)).rejects.toThrow(/truncated/);
  });
});

