import { vi } from 'vitest';

// Obviously fake secrets for tests. Each is at least 32 characters, the
// minimum getAuthConfig accepts for an HMAC key or API key.
export const TEST_SESSION_SECRET = 'test-session-secret-0123456789abcdef';
export const TEST_FLEET_SECRET = 'test-fleet-secret-0123456789abcdefgh';
export const TEST_API_KEY = 'fl_test_api_key_0123456789abcdefghijkl';
// Well-formed but unusable: tests that need a real hash call hashPassword().
export const PLACEHOLDER_HASH = 'scrypt$32768$8$1$c2FsdHNhbHRzYWx0c2FsdA$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g';

export function stubAuthEnv(overrides: Record<string, string | undefined> = {}): void {
  const env: Record<string, string | undefined> = {
    ADMIN_PASSWORD_HASH: PLACEHOLDER_HASH,
    SESSION_SECRET: TEST_SESSION_SECRET,
    FLEET_SECRET: TEST_FLEET_SECRET,
    API_KEY: TEST_API_KEY,
    PUBLIC_URL: undefined,
    DEMO_MODE: undefined,
    ...overrides,
  };
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v as string);
}
