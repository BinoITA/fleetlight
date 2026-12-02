// Restart counters per service, sampled every scan. Supervisor status alone
// isn't trusted: pm2 can keep an app in "waiting restart" for hundreds of
// restarts without ever reaching max_restarts / "errored".
export class RestartHistory {
  private readonly samples = new Map<string, Array<{ t: number; count: number }>>();

  constructor(private readonly windowMs = 10 * 60_000) {}

  record(key: string, count: number, now: number): void {
    const arr = this.samples.get(key) ?? [];
    arr.push({ t: now, count });
    while (arr.length > 0 && now - arr[0].t > this.windowMs) arr.shift();
    this.samples.set(key, arr);
  }

  // Sum of increments between consecutive samples. A counter that goes DOWN
  // (pm2 app re-added, launchd job reloaded) starts a new baseline.
  delta(key: string): number {
    const arr = this.samples.get(key);
    if (!arr || arr.length < 2) return 0;
    let d = 0;
    for (let i = 1; i < arr.length; i++) d += Math.max(0, arr[i].count - arr[i - 1].count);
    return d;
  }

  prune(keep: Set<string>): void {
    for (const k of [...this.samples.keys()]) if (!keep.has(k)) this.samples.delete(k);
  }
}
