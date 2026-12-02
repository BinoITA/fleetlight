import { describe, it, expect } from 'vitest';
import { signSession, verifySession, SESSION_COOKIE } from '../auth/session';
import { TEST_SESSION_SECRET } from './authTestEnv';

const NOW = 1_800_000_000;
const OTHER_SECRET = 'another-session-secret-0123456789abcd';

describe('session cookie', () => {
  it('is named fleetlight_session', () => {
    expect(SESSION_COOKIE).toBe('fleetlight_session');
  });

  it('verifies a cookie it signed until it expires', async () => {
    const cookie = await signSession(NOW + 60, TEST_SESSION_SECRET);
    expect(cookie).toMatch(/^v1\.\d+\.[A-Za-z0-9_-]+$/);
    expect(await verifySession(cookie, TEST_SESSION_SECRET, NOW)).toBe(true);
    expect(await verifySession(cookie, TEST_SESSION_SECRET, NOW + 59)).toBe(true);
  });

  it('verifySession rejects tampered, expired, wrong-secret cookies', async () => {
    const cookie = await signSession(NOW + 60, TEST_SESSION_SECRET);
    const [v, exp, sig] = cookie.split('.');

    // Expired: at and after the expiry second.
    expect(await verifySession(cookie, TEST_SESSION_SECRET, NOW + 60)).toBe(false);
    expect(await verifySession(cookie, TEST_SESSION_SECRET, NOW + 3600)).toBe(false);

    // Tampered: a later expiry with the old signature, a flipped signature
    // character, a truncated signature, a different version tag.
    expect(await verifySession(`${v}.${Number(exp) + 86_400}.${sig}`, TEST_SESSION_SECRET, NOW)).toBe(false);
    const flipped = sig.slice(0, -1) + (sig.endsWith('A') ? 'B' : 'A');
    expect(await verifySession(`${v}.${exp}.${flipped}`, TEST_SESSION_SECRET, NOW)).toBe(false);
    expect(await verifySession(`${v}.${exp}.${sig.slice(0, 10)}`, TEST_SESSION_SECRET, NOW)).toBe(false);
    expect(await verifySession(`v2.${exp}.${sig}`, TEST_SESSION_SECRET, NOW)).toBe(false);

    // Wrong secret.
    expect(await verifySession(cookie, OTHER_SECRET, NOW)).toBe(false);

    // Garbage.
    for (const junk of [undefined, null, '', 'v1', 'v1..', 'v1.abc.def', `v1.${exp}.!!!`, 'a.b.c.d']) {
      expect(await verifySession(junk, TEST_SESSION_SECRET, NOW)).toBe(false);
    }
  });
});
