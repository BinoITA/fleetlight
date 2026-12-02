import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST as login } from '../../app/api/auth/login/route';
import { POST as logout } from '../../app/api/auth/logout/route';
import { GET as session } from '../../app/api/auth/session/route';
import { hashPassword } from '../auth/password';
import { createRateLimiter, loginLimiter } from '../auth/rateLimit';
import { SESSION_COOKIE, verifySession } from '../auth/session';
import { stubAuthEnv, TEST_SESSION_SECRET } from './authTestEnv';

let hash = '';
beforeAll(async () => { hash = await hashPassword('correct horse battery staple'); });
beforeEach(() => { stubAuthEnv({ ADMIN_PASSWORD_HASH: hash }); loginLimiter.reset(); });
afterEach(() => { vi.unstubAllEnvs(); });

function attempt(password: unknown, ip = '192.0.2.10', proto?: string): NextRequest {
  return new NextRequest('http://127.0.0.1:3030/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, ...(proto ? { 'x-forwarded-proto': proto } : {}) },
    body: JSON.stringify({ password }),
  });
}

describe('POST /api/auth/login', () => {
  it('sets an HttpOnly, SameSite=Strict session cookie for the right password', async () => {
    const res = await login(attempt('correct horse battery staple'));
    expect(res.status).toBe(200);
    const setCookie = res.headers.get('set-cookie')!;
    expect(setCookie).toContain(`${SESSION_COOKIE}=v1.`);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Strict/i);
    expect(setCookie).toMatch(/Path=\//);
    expect(setCookie).toMatch(/Max-Age=604800/);
    expect(setCookie).not.toMatch(/Secure/i);
    const value = setCookie.split(';')[0].split('=')[1];
    expect(await verifySession(value, TEST_SESSION_SECRET, Math.floor(Date.now() / 1000))).toBe(true);
  });

  it('marks the cookie Secure behind https', async () => {
    const res = await login(attempt('correct horse battery staple', '192.0.2.11', 'https'));
    expect(res.headers.get('set-cookie')).toMatch(/Secure/i);
  });

  it('answers 401 with a clear error for a wrong or missing password', async () => {
    for (const pw of ['wrong', '', 42, undefined]) {
      const res = await login(attempt(pw));
      expect(res.status).toBe(401);
      expect(res.headers.get('set-cookie')).toBeNull();
      const body = await res.json() as { error: string };
      expect(body.error).toMatch(/password/i);
    }
  });

  it('allows 5 attempts per minute per IP, then answers 429', async () => {
    for (let i = 0; i < 5; i++) expect((await login(attempt('wrong', '192.0.2.20'))).status).toBe(401);
    const blocked = await login(attempt('correct horse battery staple', '192.0.2.20'));
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe('60');
    // Another address still gets its own budget.
    expect((await login(attempt('correct horse battery staple', '192.0.2.21'))).status).toBe(200);
  });
});

describe('POST /api/auth/logout', () => {
  it('clears the session cookie', async () => {
    const res = await logout();
    expect(res.status).toBe(200);
    const setCookie = res.headers.get('set-cookie')!;
    expect(setCookie).toContain(`${SESSION_COOKIE}=;`);
    expect(setCookie).toMatch(/Max-Age=0/);
  });
});

describe('GET /api/auth/session', () => {
  it('answers 200 once the middleware let the request through', async () => {
    const res = await session();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ signedIn: true });
    expect(res.headers.get('cache-control')).toMatch(/no-store/);
  });
});

describe('rate limiter', () => {
  it('caps each key and the total within the window', () => {
    let now = 0;
    const rl = createRateLimiter({ perKey: 2, global: 3, windowMs: 60_000, now: () => now });
    expect(rl.allow('a')).toBe(true);
    expect(rl.allow('a')).toBe(true);
    expect(rl.allow('a')).toBe(false); // per-key cap
    expect(rl.allow('b')).toBe(true);
    expect(rl.allow('c')).toBe(false); // global cap (3 accepted so far)
    now = 60_001;
    expect(rl.allow('a')).toBe(true); // window slid
  });
});
