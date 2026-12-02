import { describe, it, expect } from 'vitest';
import { FingerprintBackoff } from '../probeBackoff.js';

const TTL = 30 * 60_000;

describe('FingerprintBackoff', () => {
  it('probes a port that has never failed', () => {
    const b = new FingerprintBackoff(TTL);
    expect(b.shouldSkip(8000, 82140, 1_000)).toBe(false);
  });

  it('skips a port whose fingerprint failed, until the TTL expires', () => {
    const b = new FingerprintBackoff(TTL);
    b.recordFailure(8000, 82140, 1_000);

    expect(b.shouldSkip(8000, 82140, 1_000 + TTL - 1)).toBe(true);
    expect(b.shouldSkip(8000, 82140, 1_000 + TTL)).toBe(false);
  });

  it('re-probes immediately when a different pid takes over the port', () => {
    const b = new FingerprintBackoff(TTL);
    b.recordFailure(8000, 82140, 1_000);

    expect(b.shouldSkip(8000, 99999, 2_000)).toBe(false);
  });

  it('does not carry a failure across ports of the same process', () => {
    const b = new FingerprintBackoff(TTL);
    b.recordFailure(8000, 82140, 1_000);

    expect(b.shouldSkip(8001, 82140, 2_000)).toBe(false);
  });

  it('backs off again after a repeated failure, measured from the latest attempt', () => {
    const b = new FingerprintBackoff(TTL);
    b.recordFailure(8000, 82140, 1_000);
    b.recordFailure(8000, 82140, 1_000 + TTL);

    expect(b.shouldSkip(8000, 82140, 1_000 + TTL + 1)).toBe(true);
  });

  it('stops skipping once the port answers a fingerprint', () => {
    const b = new FingerprintBackoff(TTL);
    b.recordFailure(8000, 82140, 1_000);
    b.recordSuccess(8000, 82140);

    expect(b.shouldSkip(8000, 82140, 2_000)).toBe(false);
  });

  it('treats a missing pid as its own key rather than matching every pid', () => {
    const b = new FingerprintBackoff(TTL);
    b.recordFailure(8000, undefined, 1_000);

    expect(b.shouldSkip(8000, undefined, 2_000)).toBe(true);
    expect(b.shouldSkip(8000, 82140, 2_000)).toBe(false);
  });

  it('clear() drops all backoff state', () => {
    const b = new FingerprintBackoff(TTL);
    b.recordFailure(8000, 82140, 1_000);
    b.clear();

    expect(b.shouldSkip(8000, 82140, 2_000)).toBe(false);
    expect(b.size).toBe(0);
  });

  it('prune() evicts expired entries so the map cannot grow unbounded', () => {
    const b = new FingerprintBackoff(TTL);
    b.recordFailure(8000, 82140, 1_000);
    b.recordFailure(8001, 82141, 1_000);

    b.prune(1_000 + TTL - 1);
    expect(b.size).toBe(2);

    b.prune(1_000 + TTL);
    expect(b.size).toBe(0);
  });
});
