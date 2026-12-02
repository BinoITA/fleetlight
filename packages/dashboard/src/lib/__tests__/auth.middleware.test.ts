import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { middleware } from '../../middleware';
import { signSession, SESSION_COOKIE } from '../auth/session';
import { deriveAgentToken, AGENT_TOKEN_HEADER } from '../auth/agentToken';
import { stubAuthEnv, TEST_API_KEY, TEST_FLEET_SECRET, TEST_SESSION_SECRET } from './authTestEnv';

// The dashboard's access matrix (see middleware.ts), checked against the real
// middleware: every path class × every kind of credential.

const HOST = '127.0.0.1:3030';
const ORIGIN = `http://${HOST}`;
const PUBLIC_URL = 'https://198.51.100.10';
const EVIL_ORIGIN = 'http://203.0.113.66';

let goodSession = '';
let expiredSession = '';
let forgedSession = '';

beforeAll(async () => {
  const now = Math.floor(Date.now() / 1000);
  goodSession = await signSession(now + 3600, TEST_SESSION_SECRET);
  expiredSession = await signSession(now - 1, TEST_SESSION_SECRET);
  forgedSession = await signSession(now + 3600, 'not-the-session-secret-0123456789abcd');
});
beforeEach(() => stubAuthEnv({ PUBLIC_URL }));
afterEach(() => { vi.unstubAllEnvs(); });

type Cred = 'none' | 'session' | 'apiKey' | 'agentToken';
type Outcome = 'allow' | '401' | '302' | '403';

function request(method: string, path: string, cred: Cred, extra: Record<string, string> = {}): NextRequest {
  const headers: Record<string, string> = { host: HOST, ...extra };
  if (cred === 'session') headers.cookie = `${SESSION_COOKIE}=${goodSession}`;
  if (cred === 'apiKey') headers.authorization = `Bearer ${TEST_API_KEY}`;
  if (cred === 'agentToken') headers[AGENT_TOKEN_HEADER] = deriveAgentToken('gpu-box-1', TEST_FLEET_SECRET);
  return new NextRequest(`${ORIGIN}${path}`, { method, headers });
}

async function outcome(req: NextRequest): Promise<Outcome> {
  const res = await middleware(req);
  if (res.headers.get('x-middleware-next') === '1') return 'allow';
  if (res.status === 302) return '302';
  if (res.status === 401) {
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    return '401';
  }
  if (res.status === 403) return '403';
  throw new Error(`unexpected middleware response ${res.status}`);
}

describe('middleware decision table', () => {
  //                                         none     session  apiKey   agentToken
  const table: Array<[string, string, [Outcome, Outcome, Outcome, Outcome]]> = [
    // Public allowlist.
    ['GET', '/login',                         ['allow', 'allow', 'allow', 'allow']],
    ['POST', '/api/auth/login',               ['allow', 'allow', 'allow', 'allow']],
    ['GET', '/api/health',                    ['allow', 'allow', 'allow', 'allow']],
    ['GET', '/favicon.ico',                   ['allow', 'allow', 'allow', 'allow']],
    ['GET', '/brand/logo',                    ['allow', 'allow', 'allow', 'allow']],
    // Agent ingest: the route itself checks the token against the body's machineId.
    ['POST', '/api/agents/register',          ['allow', 'allow', 'allow', 'allow']],
    ['POST', '/api/agents/metrics',           ['allow', 'allow', 'allow', 'allow']],
    // Gateway and MCP: API key or session.
    ['GET', '/v1/models',                     ['401', 'allow', 'allow', '401']],
    ['POST', '/v1/chat/completions',          ['401', 'allow', 'allow', '401']],
    ['POST', '/api/mcp',                      ['401', 'allow', 'allow', '401']],
    // Everything else under /api: session only.
    ['GET', '/api/machines',                  ['401', 'allow', '401', '401']],
    ['POST', '/api/machines/gpu-box-1/actions', ['401', 'allow', '401', '401']],
    ['POST', '/api/auth/logout',              ['401', 'allow', '401', '401']],
    ['GET', '/api/auth/session',              ['401', 'allow', '401', '401']],
    ['GET', '/api/agents/other',              ['401', 'allow', '401', '401']],
    ['GET', '/api/health/details',            ['401', 'allow', '401', '401']],
    // Look-alikes: a trailing slash is the same route (it checks the token
    // itself), an encoded "../" is not a brand file, and only /api/mcp
    // itself takes the API key.
    ['POST', '/api/agents/register/',         ['allow', 'allow', 'allow', 'allow']],
    ['GET', '/brand/..%2fx',                  ['302', 'allow', '302', '302']],
    ['GET', '/brand/..%2fapi%2fmachines',     ['302', 'allow', '302', '302']],
    ['POST', '/api/mcp/x',                    ['401', 'allow', '401', '401']],
    // Pages: session, else a redirect to /login.
    ['GET', '/',                              ['302', 'allow', '302', '302']],
    ['GET', '/machines/gpu-box-1',            ['302', 'allow', '302', '302']],
    ['GET', '/settings',                      ['302', 'allow', '302', '302']],
  ];
  const creds: Cred[] = ['none', 'session', 'apiKey', 'agentToken'];

  for (const [method, path, expected] of table) {
    it(`${method} ${path}`, async () => {
      const got: Outcome[] = [];
      for (const cred of creds) got.push(await outcome(request(method, path, cred)));
      expect(got).toEqual(expected);
    });
  }

  it('redirects pages to /login with the original path in ?next=', async () => {
    const res = await middleware(request('GET', '/machines/gpu-box-1?tab=logs', 'none'));
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get('location')!);
    expect(loc.pathname).toBe('/login');
    expect(loc.searchParams.get('next')).toBe('/machines/gpu-box-1?tab=logs');
  });

  it('redirects to the host the browser used, not the address the server listens on', async () => {
    // Self-hosted Next builds req.nextUrl from the listen address
    // (http://localhost:3030), so a remote browser must not be sent there.
    stubAuthEnv({ PUBLIC_URL: undefined });
    const req = new NextRequest('http://localhost:3030/machines', { headers: { host: '192.0.2.5:3030' } });
    const res = await middleware(req);
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get('location')!);
    expect(loc.host).toBe('192.0.2.5:3030');
    expect(loc.protocol).toBe('http:');
    const behindTls = new NextRequest('http://localhost:3030/', { headers: { host: '198.51.100.10', 'x-forwarded-proto': 'https' } });
    expect(new URL((await middleware(behindTls)).headers.get('location')!).origin).toBe('https://198.51.100.10');
  });

  it('redirects to PUBLIC_URL when it is set, whatever the Host header says', async () => {
    const req = new NextRequest('http://localhost:3030/machines?x=1', { headers: { host: '192.0.2.5:3030' } });
    const res = await middleware(req);
    const loc = new URL(res.headers.get('location')!);
    expect(loc.origin).toBe(PUBLIC_URL);
    expect(loc.pathname).toBe('/login');
    expect(loc.searchParams.get('next')).toBe('/machines?x=1');
  });

  it('treats expired and forged cookies as no session', async () => {
    for (const cookie of [expiredSession, forgedSession, 'garbage']) {
      const headers = { cookie: `${SESSION_COOKIE}=${cookie}` };
      expect(await outcome(request('GET', '/api/machines', 'none', headers))).toBe('401');
      expect(await outcome(request('GET', '/', 'none', headers))).toBe('302');
      expect(await outcome(request('GET', '/v1/models', 'none', headers))).toBe('401');
    }
  });

  it('answers OpenAI-shaped 401s on /v1', async () => {
    const res = await middleware(request('POST', '/v1/chat/completions', 'none'));
    const body = await res.json() as { error: { type: string; message: string } };
    expect(body.error.type).toBe('invalid_api_key');
    expect(body.error.message).toMatch(/API key/);
  });

  it('rejects a wrong API key', async () => {
    const req = request('GET', '/v1/models', 'none', { authorization: 'Bearer fl_wrong_key_0123456789abcdefghijklmn' });
    expect(await outcome(req)).toBe('401');
  });
});

describe('middleware Origin check on cookie-authenticated writes', () => {
  it('403s a write whose Origin is neither the Host nor PUBLIC_URL', async () => {
    for (const [method, path] of [
      ['POST', '/api/machines/gpu-box-1/actions'],
      ['PATCH', '/api/alerts/config'],
      ['DELETE', '/api/machines/gpu-box-1'],
      ['POST', '/api/mcp'],
      ['POST', '/v1/chat/completions'],
      ['POST', '/api/auth/logout'],
    ]) {
      expect(await outcome(request(method, path, 'session', { origin: EVIL_ORIGIN }))).toBe('403');
      expect(await outcome(request(method, path, 'session', { origin: 'null' }))).toBe('403');
    }
  });

  it('allows same-origin writes, PUBLIC_URL writes and writes without an Origin header', async () => {
    const path = '/api/machines/gpu-box-1/actions';
    expect(await outcome(request('POST', path, 'session', { origin: ORIGIN }))).toBe('allow');
    expect(await outcome(request('POST', path, 'session', { origin: PUBLIC_URL }))).toBe('allow');
    expect(await outcome(request('POST', path, 'session'))).toBe('allow');
  });

  it('does not check Origin on reads, or on API-key requests (no cookie, no CSRF)', async () => {
    expect(await outcome(request('GET', '/api/machines', 'session', { origin: EVIL_ORIGIN }))).toBe('allow');
    expect(await outcome(request('POST', '/v1/chat/completions', 'apiKey', { origin: EVIL_ORIGIN }))).toBe('allow');
  });

  it('a 403 says what is wrong in JSON', async () => {
    const res = await middleware(request('POST', '/api/machines/gpu-box-1/actions', 'session', { origin: EVIL_ORIGIN }));
    expect(res.status).toBe(403);
    const body = await res.json() as { error: string };
    expect(body.error).toMatch(/origin/i);
  });
});

describe('middleware without secrets', () => {
  it('fails closed with 503 instead of letting requests through', async () => {
    stubAuthEnv({ SESSION_SECRET: undefined });
    const res = await middleware(request('GET', '/api/machines', 'session'));
    expect(res.status).toBe(503);
    const page = await middleware(request('GET', '/', 'session'));
    expect(page.status).toBe(503);
    // The public health check still answers, so monitors see the process.
    expect(await outcome(request('GET', '/api/health', 'none'))).toBe('allow');
  });
});
