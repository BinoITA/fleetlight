// Negative-result cache for the port-fingerprint discovery path.
//
// selectBlindCandidates() promotes every unclaimed TCP listener (with a backend
// hint for well-known ports like 1234 and 11434) to a fingerprint candidate. That's correct
// for discovery — it's how a GUI-launched LM Studio or an unrecognized
// OpenAI-compatible server gets found — but a listener that ISN'T a model
// server gets re-probed every detection cycle (~every 5s) forever. On one Mac
// an unrelated FastAPI app on :8000 was logging ~12 `GET /v1/models 404`
// lines/min, indefinitely.
//
// So: remember which (port, pid) pairs failed their fingerprint and skip them
// until the TTL expires. Discovery still works — it just costs one probe per
// TTL instead of one per cycle.
//
// Keyed by pid as well as port so a real model server replacing the listener
// is picked up on the very next cycle rather than waiting out the TTL. When
// the OS didn't give us a pid the key degrades to the port alone, which errs
// toward the safe direction: a *different* pid never inherits another
// process's backoff.
//
// Deliberately NOT applied to process- or docker-derived candidates: those are
// recognized inference servers, and a vllm cold-loading a 70B legitimately
// fails its fingerprint for a few cycles before it starts answering. Backing
// those off for half an hour would blank them from the dashboard.
export class FingerprintBackoff {
  private failures = new Map<string, number>();

  constructor(private readonly ttlMs: number) {}

  get size(): number {
    return this.failures.size;
  }

  shouldSkip(port: number, pid: number | undefined, now: number): boolean {
    const key = this.key(port, pid);
    const failedAt = this.failures.get(key);
    if (failedAt === undefined) return false;
    if (now - failedAt >= this.ttlMs) {
      this.failures.delete(key);
      return false;
    }
    return true;
  }

  recordFailure(port: number, pid: number | undefined, now: number): void {
    this.failures.set(this.key(port, pid), now);
  }

  recordSuccess(port: number, pid: number | undefined): void {
    this.failures.delete(this.key(port, pid));
  }

  // Evicts expired entries. shouldSkip() self-heals the ports it's asked
  // about, but a port that stops listening entirely is never asked about
  // again — without this its entry would linger for the agent's lifetime.
  prune(now: number): void {
    for (const [key, failedAt] of this.failures) {
      if (now - failedAt >= this.ttlMs) this.failures.delete(key);
    }
  }

  clear(): void {
    this.failures.clear();
  }

  private key(port: number, pid: number | undefined): string {
    return `${port}:${pid ?? 'nopid'}`;
  }
}
