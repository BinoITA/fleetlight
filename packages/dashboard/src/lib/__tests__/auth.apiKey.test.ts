import { describe, it, expect } from 'vitest';
import { checkApiKey } from '../auth/apiKey';
import { TEST_API_KEY } from './authTestEnv';

describe('checkApiKey', () => {
  it('accepts "Bearer <API_KEY>" only', async () => {
    expect(await checkApiKey(`Bearer ${TEST_API_KEY}`, TEST_API_KEY)).toBe(true);
    expect(await checkApiKey(`bearer ${TEST_API_KEY}`, TEST_API_KEY)).toBe(true);
    expect(await checkApiKey(TEST_API_KEY, TEST_API_KEY)).toBe(false);
    expect(await checkApiKey(`Bearer ${TEST_API_KEY}x`, TEST_API_KEY)).toBe(false);
    expect(await checkApiKey(`Bearer ${TEST_API_KEY.slice(0, -1)}`, TEST_API_KEY)).toBe(false);
    expect(await checkApiKey('Bearer ', TEST_API_KEY)).toBe(false);
    expect(await checkApiKey(null, TEST_API_KEY)).toBe(false);
    expect(await checkApiKey(undefined, TEST_API_KEY)).toBe(false);
  });

  it('never accepts anything when the configured key is empty', async () => {
    expect(await checkApiKey('Bearer ', '')).toBe(false);
    expect(await checkApiKey('Bearer x', '')).toBe(false);
  });
});
