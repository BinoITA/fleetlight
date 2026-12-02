import { describe, it, expect } from 'vitest';
import { getAuthConfig, MissingConfigError } from '../auth/config';
import { PLACEHOLDER_HASH, TEST_API_KEY, TEST_FLEET_SECRET, TEST_SESSION_SECRET } from './authTestEnv';

const FULL = {
  ADMIN_PASSWORD_HASH: PLACEHOLDER_HASH,
  SESSION_SECRET: TEST_SESSION_SECRET,
  FLEET_SECRET: TEST_FLEET_SECRET,
  API_KEY: TEST_API_KEY,
};

describe('getAuthConfig', () => {
  it('returns the secrets when every required variable is set', () => {
    const cfg = getAuthConfig({ ...FULL, PUBLIC_URL: 'https://198.51.100.10:3030/' });
    expect(cfg.sessionSecret).toBe(TEST_SESSION_SECRET);
    expect(cfg.fleetSecret).toBe(TEST_FLEET_SECRET);
    expect(cfg.apiKey).toBe(TEST_API_KEY);
    expect(cfg.adminPasswordHash).toBe(PLACEHOLDER_HASH);
    expect(cfg.publicUrl).toBe('https://198.51.100.10:3030');
    expect(cfg.demoMode).toBe(false);
  });

  it('getAuthConfig throws listing missing env names', () => {
    let err: unknown;
    try {
      getAuthConfig({ SESSION_SECRET: TEST_SESSION_SECRET, API_KEY: '  ' });
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(MissingConfigError);
    const e = err as MissingConfigError;
    expect(e.missing).toEqual(['ADMIN_PASSWORD_HASH', 'FLEET_SECRET', 'API_KEY']);
    expect(e.message).toContain('Missing: ADMIN_PASSWORD_HASH, FLEET_SECRET, API_KEY.');
    // The message says what to do, not only what is wrong.
    expect(e.message).toMatch(/hash-password\.mjs/);
  });

  it('DEMO_MODE does not bypass the check', () => {
    expect(() => getAuthConfig({ DEMO_MODE: '1' })).toThrow(MissingConfigError);
    expect(getAuthConfig({ ...FULL, DEMO_MODE: '1' }).demoMode).toBe(true);
  });

  it('rejects secrets too short to resist guessing, and a malformed password hash', () => {
    let err: unknown;
    try {
      getAuthConfig({ ...FULL, SESSION_SECRET: 'short', ADMIN_PASSWORD_HASH: 'hunter2' });
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(MissingConfigError);
    const e = err as MissingConfigError;
    expect(e.missing).toEqual([]);
    expect(e.invalid).toEqual(['ADMIN_PASSWORD_HASH', 'SESSION_SECRET']);
    expect(e.message).toContain('SESSION_SECRET');
  });

  it('a low-N hash fails at startup, not at login', () => {
    // Same parser as verifyPassword: what starts up can verify, and the reverse.
    const lowN = PLACEHOLDER_HASH.replace('scrypt$32768$', 'scrypt$1024$');
    let err: unknown;
    try { getAuthConfig({ ...FULL, ADMIN_PASSWORD_HASH: lowN }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(MissingConfigError);
    expect((err as MissingConfigError).invalid).toEqual(['ADMIN_PASSWORD_HASH']);
    expect((err as MissingConfigError).message).toMatch(/N must be a power of 2 from 16384 to 131072/);
    expect((err as MissingConfigError).message).toMatch(/hash-password\.mjs/);

    for (const bad of ['scrypt$262144$8$1', 'scrypt$32768$32$1', 'scrypt$32768$8$8', 'scrypt$30000$8$1', 'scrypt$32768$0$1']) {
      expect(() => getAuthConfig({ ...FULL, ADMIN_PASSWORD_HASH: PLACEHOLDER_HASH.replace('scrypt$32768$8$1', bad) }), bad).toThrow(MissingConfigError);
    }
    for (const good of ['scrypt$16384$1$1', 'scrypt$131072$16$4']) {
      expect(() => getAuthConfig({ ...FULL, ADMIN_PASSWORD_HASH: PLACEHOLDER_HASH.replace('scrypt$32768$8$1', good) }), good).not.toThrow();
    }
  });

  it('rejects a PUBLIC_URL that is not an http(s) URL', () => {
    expect(() => getAuthConfig({ ...FULL, PUBLIC_URL: 'gpu-box-1:3030' })).toThrow(/PUBLIC_URL/);
  });
});
