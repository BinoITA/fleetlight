// packages/dashboard/src/lib/__tests__/percentile.test.ts
import { describe, it, expect } from 'vitest';
import { percentile } from '../analytics/percentile';

describe('percentile', () => {
  it('returns 0 for an empty array', () => {
    expect(percentile([], 0.5)).toBe(0);
  });
  it('returns the only element for a single-item array', () => {
    expect(percentile([42], 0.95)).toBe(42);
  });
  it('picks the p50 element (nearest-rank, zero-based)', () => {
    expect(percentile([1, 2, 3, 4, 5], 0.5)).toBe(3);
  });
  it('picks the p95 element and never overflows the array', () => {
    const sorted = Array.from({ length: 100 }, (_, i) => i + 1); // 1..100
    expect(percentile(sorted, 0.95)).toBe(95);
    expect(percentile(sorted, 1)).toBe(100);
  });
});
