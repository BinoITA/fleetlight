import { describe, it, expect } from 'vitest';
import { checkPort, createVerifier, type VerifierDeps } from '../verify.js';
import type { Pm2App } from '../sources/pm2.js';

type Handler = (url: string, init?: RequestInit) => { status: number; body: unknown };
const fakeFetch = (h: Handler): typeof fetch => (async (input: RequestInfo | URL, init?: RequestInit) => {
  const { status, body } = h(String(input), init);
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}) as typeof fetch;

const healthy: Handler = (url) => url.endsWith('/v1/models')
  ? { status: 200, body: { data: [{ id: 'phi-3.5-mini' }] } }
  : { status: 200, body: { choices: [{ message: { content: 'p' } }] } };

function deps(over: Partial<VerifierDeps> = {}): VerifierDeps & { clock: { t: number } } {
  const clock = { t: 0 };
  return {
    clock,
    fetch: fakeFetch(healthy),
    listPm2: async () => [],
    serviceRestarts: async () => 3,
    sleep: async (ms: number) => { clock.t += ms; },
    now: () => clock.t,
    ...over,
  };
}
const app = (name: string, status: string, restarts: number): Pm2App => ({ name, pmId: 0, pid: 1, status, restarts, args: [] });

describe('checkPort', () => {
  it('passes on a 1-token chat', async () => {
    expect(await checkPort(8081, fakeFetch(healthy))).toEqual({ ok: true, detail: ':8081 phi-3.5-mini answered a 1-token chat' });
  });

  it('falls back to embeddings when chat is refused', async () => {
    const f = fakeFetch(url => url.endsWith('/v1/models') ? { status: 200, body: { data: [{ id: 'nomic-embed-text' }] } }
      : url.endsWith('/chat/completions') ? { status: 400, body: { error: 'not a chat model' } } : { status: 200, body: { data: [] } });
    expect((await checkPort(8081, f)).detail).toBe(':8081 nomic-embed-text answered an embeddings request');
  });

  it('fails a zombie that lists models but cannot generate', async () => {
    const f = fakeFetch(url => url.endsWith('/v1/models') ? { status: 200, body: { data: [{ id: 'm' }] } } : { status: 500, body: {} });
    expect(await checkPort(8091, f)).toEqual({ ok: false, detail: ':8091 chat → HTTP 500' });
  });
});

describe('verifier', () => {
  it('ports: retries until the server answers', async () => {
    let calls = 0;
    const d = deps({ fetch: fakeFetch((url, init) => { if (url.endsWith('/v1/models')) calls++; return calls < 3 ? { status: 503, body: {} } : healthy(url, init); }) });
    const r = await createVerifier(d).verify({ kind: 'ports', ports: [8081], timeoutMs: 600_000 });
    expect(r.ok).toBe(true);
    expect(calls).toBe(3);
  });

  it('ports: gives up at the deadline', async () => {
    const d = deps({ fetch: fakeFetch(() => ({ status: 503, body: {} })) });
    const r = await createVerifier(d).verify({ kind: 'ports', ports: [8081], timeoutMs: 60_000 });
    expect(r.ok).toBe(false);
    expect(r.details[0]).toMatch(/:8081/);
  });

  it('pm2-settle: waits for the daemon, then for stable restart counts, then checks ports', async () => {
    const seq: Array<Pm2App[] | null> = [null, null, [app('a', 'launching', 0)], [app('a', 'online', 1)]];
    const d = deps({ listPm2: async () => seq.length > 1 ? seq.shift()! : seq[0] });
    const r = await createVerifier(d).verify({ kind: 'pm2-settle', apps: ['a'], ports: [8081], timeoutMs: 600_000 });
    expect(r.ok).toBe(true);
    expect(r.details.join(' ')).toMatch(/online and stable/);
  });

  it('pm2-settle: gives the LaunchAgent a head start before the first pm2 poll', async () => {
    let firstPollAt: number | null = null;
    const d = deps();
    d.listPm2 = async () => { firstPollAt ??= d.clock.t; return [app('a', 'online', 0)]; };
    await createVerifier(d).verify({ kind: 'pm2-settle', apps: ['a'], ports: [], timeoutMs: 600_000 });
    expect(firstPollAt).toBeGreaterThanOrEqual(5_000);
  });

  it('pm2-settle: an app that keeps restarting fails', async () => {
    let n = 0;
    const d = deps({ listPm2: async () => [app('a', 'online', n++)] });
    const r = await createVerifier(d).verify({ kind: 'pm2-settle', apps: ['a'], ports: [], timeoutMs: 120_000 });
    expect(r.ok).toBe(false);
  });

  it('service-quiet: same restart count after the quiet period', async () => {
    expect((await createVerifier(deps()).verify({ kind: 'service-quiet', supervisor: 'pm2', id: 'x', quietMs: 60_000 })).ok).toBe(true);
    let n = 0;
    const loud = deps({ serviceRestarts: async () => n++ });
    expect((await createVerifier(loud).verify({ kind: 'service-quiet', supervisor: 'pm2', id: 'x', quietMs: 60_000 })).ok).toBe(false);
  });

  it('none: nothing to check', async () => {
    expect(await createVerifier(deps()).verify({ kind: 'none' })).toEqual({ ok: true, details: ['nothing to verify'] });
  });
});
