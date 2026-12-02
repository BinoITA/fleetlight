// Sliding-window rate limiter for the login route: a cap per key (client IP)
// plus a global cap. In memory, so it resets when the dashboard restarts,
// which is fine for one process and one admin.
//
// The per-IP key comes from X-Forwarded-For, which a client can forge, so the
// per-IP cap is best effort. The global cap is the real ceiling on password
// guessing: 30 a minute against a scrypt hash.

export interface RateLimiter {
  /** Records an attempt and says whether it is allowed. Rejected attempts are not counted. */
  allow(key: string): boolean;
  reset(): void;
}

export function createRateLimiter(opts: { perKey: number; global: number; windowMs: number; now?: () => number }): RateLimiter {
  const now = opts.now ?? Date.now;
  let all: number[] = [];
  const byKey = new Map<string, number[]>();

  return {
    allow(key: string): boolean {
      const t = now();
      const cutoff = t - opts.windowMs;
      all = all.filter(x => x > cutoff);
      // Drop idle keys so the map cannot grow without bound.
      for (const [k, ts] of byKey) {
        const fresh = ts.filter(x => x > cutoff);
        if (fresh.length) byKey.set(k, fresh); else byKey.delete(k);
      }
      const mine = byKey.get(key) ?? [];
      if (mine.length >= opts.perKey || all.length >= opts.global) return false;
      mine.push(t);
      byKey.set(key, mine);
      all.push(t);
      return true;
    },
    reset(): void {
      all = [];
      byKey.clear();
    },
  };
}

/** 5 attempts a minute per IP, 30 a minute in total. */
export const loginLimiter = createRateLimiter({ perKey: 5, global: 30, windowMs: 60_000 });
