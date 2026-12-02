import { describe, it, expect } from 'vitest';
import { createBusyLogger, normalizeDashboardUrl, pushWithRetry, shouldRetryPush, shouldUseFallback } from '../dashboards.js';

describe('normalizeDashboardUrl', () => {
  it('trims whitespace and strips trailing slashes', () => {
    expect(normalizeDashboardUrl(' http://a:3030/ ')).toBe('http://a:3030');
    expect(normalizeDashboardUrl('http://b:3030//')).toBe('http://b:3030');
    expect(normalizeDashboardUrl('http://c:3030')).toBe('http://c:3030');
  });
});

describe('shouldUseFallback', () => {
  it('only when every attempt got no answer at all', () => {
    expect(shouldUseFallback(['network', 'network', 'network', 'network'])).toBe(true);
    expect(shouldUseFallback(['network', 503])).toBe(false);
    expect(shouldUseFallback([400])).toBe(false);
    expect(shouldUseFallback([])).toBe(false);
  });
});

describe('shouldRetryPush', () => {
  it('retries a failed push within the tick only on 5xx, and not on 503 (dashboard busy)', () => {
    expect(shouldRetryPush(500)).toBe(true);
    expect(shouldRetryPush(502)).toBe(true);
    expect(shouldRetryPush(504)).toBe(true);
    // 503 + Retry-After: the next 5 s tick is the retry.
    expect(shouldRetryPush(503)).toBe(false);
    for (const s of [200, 400, 401, 403, 411, 413]) expect(shouldRetryPush(s)).toBe(false);
  });
});

describe('createBusyLogger', () => {
  it('warns after 3 consecutive 503 pushes, at most once a minute, and resets on any other answer', () => {
    const lines: string[] = [];
    let now = 0;
    const busy = createBusyLogger({ log: l => lines.push(l), now: () => now });

    busy(503); busy(503);
    expect(lines).toEqual([]);
    busy(503);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/Dashboard busy \(503\) — will retry/);

    // A push every 5 s for the rest of the minute: still one line.
    for (let t = 5_000; t < 60_000; t += 5_000) { now = t; busy(503); }
    expect(lines).toHaveLength(1);
    now = 60_000; busy(503);
    expect(lines).toHaveLength(2);

    // A success resets the streak: two more 503s are not enough.
    now = 200_000; busy(200); busy(503); busy(503);
    expect(lines).toHaveLength(2);
    busy(503);
    expect(lines).toHaveLength(3);

    // Other errors do not count as busy, and break the streak.
    now = 400_000; busy(200); busy(503); busy(503); busy(500); busy(503);
    expect(lines).toHaveLength(3);
  });
});


describe('pushWithRetry (the push loop, wired to the busy logger as index.ts wires it)', () => {
  // One push tick against a dashboard that answers each attempt with the
  // next status from the list ('network' = no answer). Returns the outcomes
  // and how many requests were made.
  function dashboard(answers: Array<number | 'network'>) {
    let calls = 0;
    const fetchFake = (async () => {
      const a = answers[Math.min(calls, answers.length - 1)];
      calls += 1;
      if (a === 'network') throw new TypeError('fetch failed');
      return new Response('{}', { status: a });
    }) as typeof fetch;
    return { fetchFake, calls: () => calls };
  }

  function agent() {
    const lines: string[] = [];
    const notePushStatus = createBusyLogger({ log: l => lines.push(l), now: () => 0 });
    let unauthorized = 0;
    const tick = async (answers: Array<number | 'network'>) => {
      const d = dashboard(answers);
      const outcomes = await pushWithRetry({
        url: 'http://dash:3030/api/agents/metrics',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        onStatus: notePushStatus,
        onUnauthorized: () => { unauthorized += 1; },
        fetch: d.fetchFake,
        sleep: async () => {},
      });
      return { outcomes, calls: d.calls() };
    };
    return { tick, lines, unauthorized: () => unauthorized };
  }

  it('a success between 503s resets the busy count: 503, 200, 503, 200, 503 logs nothing', async () => {
    const a = agent();
    for (const status of [503, 200, 503, 200, 503]) await a.tick([status]);
    expect(a.lines).toEqual([]);
    // Two more 503 ticks make three in a row: now it warns, once.
    await a.tick([503]);
    expect(a.lines).toEqual([]);
    await a.tick([503]);
    expect(a.lines).toHaveLength(1);
    expect(a.lines[0]).toMatch(/Dashboard busy \(503\) — will retry\. 3 pushes in a row/);
  });

  it('a 503 ends the tick at once; a 500 is retried within the tick; a success stops the retries', async () => {
    const a = agent();
    expect(await a.tick([503])).toEqual({ outcomes: [503], calls: 1 });
    expect(await a.tick([500])).toEqual({ outcomes: [500, 500, 500, 500], calls: 4 });
    expect(await a.tick([500, 200])).toEqual({ outcomes: [500, 200], calls: 2 });
    expect(await a.tick([401])).toEqual({ outcomes: [401], calls: 1 });
    expect(a.unauthorized()).toBe(1);
  });

  it('network failures are retried and reported for the fallback decision', async () => {
    const a = agent();
    const r = await a.tick(['network']);
    expect(r).toEqual({ outcomes: ['network', 'network', 'network', 'network'], calls: 4 });
    expect(shouldUseFallback(r.outcomes)).toBe(true);
    expect(shouldUseFallback((await a.tick(['network', 200])).outcomes)).toBe(false);
  });
});
