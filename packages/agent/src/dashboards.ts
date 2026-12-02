// Helpers for the agent's dashboard URLs: the primary (DASHBOARD_URL) and the
// optional fallback (dashboardFallbackUrl in the agent config file). Pure so
// they can be unit-tested; index.ts supplies the URLs and push outcomes.

export const normalizeDashboardUrl = (u: string): string => u.trim().replace(/\/+$/, '');

// Outcome of each primary push/registration attempt: an HTTP status, or
// 'network' when no answer came back. Only a run of pure network failures
// means "the primary address is unreachable from here" (host off the VPN);
// an HTTP error means the dashboard answered and a fallback would get the same.
export function shouldUseFallback(outcomes: Array<number | 'network'>): boolean {
  return outcomes.length > 0 && outcomes.every(o => o === 'network');
}

// Whether a failed push should be retried within the same tick. Only for a
// 5xx that may clear in a moment; not for 503, the dashboard saying it is busy
// (with Retry-After), where hammering it 4 times a tick would add to the load:
// the next tick, 5 s later, is the retry. A 4xx (validation, bad token,
// blocked, too large) won't change by retrying.
export function shouldRetryPush(status: number): boolean {
  return status >= 500 && status !== 503;
}

/**
 * Logs "Dashboard busy (503) — will retry" once 3 pushes in a row got a 503,
 * then at most once a minute while it lasts. Any other answer ends the
 * streak. Pushes run every 5 s, so a busy dashboard would otherwise either
 * fill the log or, unlogged, leave a silent gap in the charts.
 */
export function createBusyLogger(opts: { log?: (line: string) => void; now?: () => number; threshold?: number; intervalMs?: number } = {}) {
  const log = opts.log ?? (line => console.warn(line));
  const now = opts.now ?? Date.now;
  const threshold = opts.threshold ?? 3;
  const intervalMs = opts.intervalMs ?? 60_000;
  let streak = 0;
  let last = -Infinity;
  return (status: number): void => {
    if (status !== 503) { streak = 0; return; }
    streak += 1;
    if (streak < threshold) return;
    const t = now();
    if (t - last < intervalMs) return;
    last = t;
    log(`[agent] Dashboard busy (503) — will retry. ${streak} pushes in a row were refused; the next push is in a few seconds.`);
  };
}


/** Waits before each in-tick push attempt: the first goes at once. */
export const PUSH_BACKOFFS_MS = [0, 250, 500, 1000];

export interface PushOptions {
  /** The metrics endpoint: `${DASHBOARD_URL}/api/agents/metrics`. */
  url: string;
  headers: Record<string, string>;
  body: string;
  /** Sees the HTTP status of every answered attempt (the busy logger). */
  onStatus: (status: number) => void;
  /** Called on a 401 (the token was refused). */
  onUnauthorized?: () => void;
  debug?: (line: string) => void;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * One push tick: POSTs the metrics, retrying within the tick (backoff 250 ms
 * → 500 ms → 1 s) on network failures and on a transient 5xx
 * (shouldRetryPush). A success, a 4xx or a 503 ends the tick. Returns the
 * outcome of each attempt, for shouldUseFallback.
 */
export async function pushWithRetry(o: PushOptions): Promise<Array<number | 'network'>> {
  const doFetch = o.fetch ?? fetch;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const outcomes: Array<number | 'network'> = [];
  for (let i = 0; i < PUSH_BACKOFFS_MS.length; i++) {
    if (PUSH_BACKOFFS_MS[i] > 0) await sleep(PUSH_BACKOFFS_MS[i]);
    try {
      o.debug?.(`[push] attempt ${i + 1} → ${o.url}`);
      const res = await doFetch(o.url, {
        method: 'POST',
        headers: o.headers,
        body: o.body,
        // Per-attempt abort. The 15s Promise.race in the push loop only
        // stops AWAITING a hung push — it never cancels the fetch, so
        // without this a TCP-accepted-but-unresponsive dashboard leaked one
        // hung socket per tick (an agent once went silent for >2 days this way).
        signal: AbortSignal.timeout(3_000),
      });
      o.debug?.(`[push] attempt ${i + 1} status=${res.status}`);
      outcomes.push(res.status);
      // Drain the body — we only care about status, and an unconsumed body
      // pins the keep-alive socket in undici's pool (one per 5s tick).
      try { await res.body?.cancel(); } catch { /* already closed */ }
      // Every answer, success included: a success ends a run of 503s.
      o.onStatus(res.status);
      if (res.ok) return outcomes;
      if (res.status === 401) o.onUnauthorized?.();
      // Retry within the tick only on a transient 5xx and on network
      // failures (shouldRetryPush). A 4xx is structural (validation, bad
      // token, blocked) and a 503 means busy: both wait for the next tick
      // (a run of 503s is logged once a minute by the busy logger).
      if (!shouldRetryPush(res.status)) return outcomes;
    } catch (err) {
      outcomes.push('network');
      if (o.debug) {
        const e = err as Error & { cause?: unknown };
        const causeStr = e.cause instanceof Error ? `${e.cause.name}: ${e.cause.message}` : String(e.cause ?? '');
        o.debug(`[push] attempt ${i + 1} threw: ${e.message} | cause: ${causeStr}`);
      }
      // network error — try again after backoff
    }
  }
  return outcomes;
}
