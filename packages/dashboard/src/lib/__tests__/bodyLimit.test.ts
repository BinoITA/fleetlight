import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST as register } from '../../app/api/agents/register/route';
import { POST as metrics } from '../../app/api/agents/metrics/route';
import { POST as login } from '../../app/api/auth/login/route';
import { loginLimiter } from '../auth/rateLimit';
import { AGENT_METRICS_MAX_BYTES, AGENT_REGISTER_MAX_BYTES, LOGIN_MAX_BYTES, readJsonBody } from '../readJsonBody';
import { stubAuthEnv } from './authTestEnv';

// The three routes that read a body before anyone is authenticated must not
// buffer an unbounded body: agent routes check the token's shape first, and
// all three stop at 1 MB, by Content-Length or while reading.

// None of these requests should get as far as the database.
vi.mock('../db', () => ({ getDb: () => { throw new Error('database reached'); } }));

beforeEach(() => { stubAuthEnv(); loginLimiter.reset(); });
afterEach(() => { vi.unstubAllEnvs(); });

const WELL_FORMED_TOKEN = 'A'.repeat(43); // right length and alphabet, wrong value

/** A body of `total` bytes in 64 KB chunks, produced only when read. */
function lazyBody(total: number): { stream: ReadableStream<Uint8Array>; produced: () => number } {
  let produced = 0;
  const chunk = new Uint8Array(64 * 1024).fill(0x20);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (produced >= total) { controller.close(); return; }
      produced += chunk.byteLength;
      controller.enqueue(chunk);
    },
  }, { highWaterMark: 0 });
  return { stream, produced: () => produced };
}

function post(path: string, body: BodyInit | null, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(`http://127.0.0.1:3030${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
    // Node requires duplex for a streamed request body.
    duplex: 'half',
  } as unknown as ConstructorParameters<typeof NextRequest>[1]);
}

const MB = 1024 * 1024;

describe('agent ingest routes', () => {
  it('caps register at 1 MB and metrics pushes at 8 MB', () => {
    expect(AGENT_REGISTER_MAX_BYTES).toBe(1 * MB);
    expect(AGENT_METRICS_MAX_BYTES).toBe(8 * MB);
    expect(LOGIN_MAX_BYTES).toBe(1 * MB);
  });

  it('metrics route accepts a 2 MB body with a well-formed token header and rejects 9 MB with 413', async () => {
    // 2 MB: read in full, then judged on the token (this one is well-formed
    // but wrong, so 401), not refused for size.
    const ok = lazyBody(2 * MB);
    const accepted = await metrics(post('/api/agents/metrics', ok.stream, { 'x-agent-token': WELL_FORMED_TOKEN }));
    expect(accepted.status).toBe(401);
    expect(ok.produced()).toBeGreaterThanOrEqual(2 * MB);

    // 9 MB: refused by Content-Length without reading, and while reading without one.
    const declared = lazyBody(10);
    const byLength = await metrics(post('/api/agents/metrics', declared.stream, { 'x-agent-token': WELL_FORMED_TOKEN, 'content-length': String(9 * MB) }));
    expect(byLength.status).toBe(413);
    expect((await byLength.json() as { error: string }).error).toMatch(/8 MB/);
    expect(declared.produced()).toBe(0);
    const streamed = lazyBody(9 * MB);
    const byStream = await metrics(post('/api/agents/metrics', streamed.stream, { 'x-agent-token': WELL_FORMED_TOKEN }));
    expect(byStream.status).toBe(413);
    expect(streamed.produced()).toBeLessThanOrEqual(8 * MB + 64 * 1024);
  });

  for (const [name, handler, limit] of [['register', register, AGENT_REGISTER_MAX_BYTES], ['metrics', metrics, AGENT_METRICS_MAX_BYTES]] as const) {
    it(`${name}: a missing or wrong-length X-Agent-Token is refused before the body is read`, async () => {
      const attempts: Array<Record<string, string>> = [{}, { 'x-agent-token': 'short' }, { 'x-agent-token': 'A'.repeat(44) }, { 'x-agent-token': `${'A'.repeat(42)}!` }];
      for (const headers of attempts) {
        const body = lazyBody(5 * 1024 * 1024);
        const req = post(`/api/agents/${name}`, body.stream, headers);
        const res = await handler(req);
        expect(res.status).toBe(401);
        expect((await res.json() as { error: string }).error).toMatch(/AGENT_TOKEN/);
        expect(body.produced()).toBe(0);
        expect(req.bodyUsed).toBe(false);
      }
    });

    it(`${name}: a Content-Length over its cap is refused with 413 before reading`, async () => {
      const body = lazyBody(10);
      const req = post(`/api/agents/${name}`, body.stream, { 'x-agent-token': WELL_FORMED_TOKEN, 'content-length': String(limit + 1) });
      const res = await handler(req);
      expect(res.status).toBe(413);
      expect(body.produced()).toBe(0);
    });

    it(`${name}: a body without Content-Length stops at its cap while reading`, async () => {
      const body = lazyBody(limit + 4 * MB);
      const res = await handler(post(`/api/agents/${name}`, body.stream, { 'x-agent-token': WELL_FORMED_TOKEN }));
      expect(res.status).toBe(413);
      expect((await res.json() as { error: string }).error).toMatch(new RegExp(`${limit / MB} MB`));
      // Reading stopped soon after the cap, not at the end of the body.
      expect(body.produced()).toBeLessThanOrEqual(limit + 64 * 1024);
    });
  }

  it('a well-formed but wrong token still gets 401 after the body is read', async () => {
    const res = await register(post('/api/agents/register', JSON.stringify({ machineId: 'gpu-box-1' }), { 'x-agent-token': WELL_FORMED_TOKEN }));
    expect(res.status).toBe(401);
  });
});

describe('login route', () => {
  it('refuses a Content-Length over 1 MB with 413 before reading', async () => {
    const body = lazyBody(10);
    const res = await login(post('/api/auth/login', body.stream, { 'content-length': String(LOGIN_MAX_BYTES + 1) }));
    expect(res.status).toBe(413);
    expect(body.produced()).toBe(0);
  });

  it('stops reading a body without Content-Length at 1 MB', async () => {
    const body = lazyBody(8 * 1024 * 1024);
    const res = await login(post('/api/auth/login', body.stream));
    expect(res.status).toBe(413);
    expect(body.produced()).toBeLessThanOrEqual(LOGIN_MAX_BYTES + 64 * 1024);
  });
});

describe('readJsonBody', () => {
  it('parses JSON under the cap and treats junk as null', async () => {
    expect(await readJsonBody(post('/x', JSON.stringify({ a: 1 })), LOGIN_MAX_BYTES)).toEqual({ ok: true, value: { a: 1 } });
    expect(await readJsonBody(post('/x', '{not json'), LOGIN_MAX_BYTES)).toEqual({ ok: true, value: null });
    expect(await readJsonBody(post('/x', null), LOGIN_MAX_BYTES)).toEqual({ ok: true, value: null });
    const junkLength = await readJsonBody(post('/x', '{}', { 'content-length': 'abc' }), LOGIN_MAX_BYTES);
    expect(junkLength.ok).toBe(false);
  });
});
