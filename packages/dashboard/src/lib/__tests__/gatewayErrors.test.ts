// packages/dashboard/src/lib/__tests__/gatewayErrors.test.ts
import { describe, it, expect } from 'vitest';
import { normalizeErrorReason, groupErrorsByStatus, groupErrorsByReason } from '../analytics/gatewayErrors';

describe('normalizeErrorReason', () => {
  it('maps null/empty to "unknown"', () => {
    expect(normalizeErrorReason(null)).toBe('unknown');
    expect(normalizeErrorReason('   ')).toBe('unknown');
  });
  it('collapses digit runs so per-port/id messages bucket together', () => {
    expect(normalizeErrorReason('no slots free on port 28081')).toBe('no slots free on port #');
    expect(normalizeErrorReason('no slots free on port 28082')).toBe('no slots free on port #');
  });
  it('truncates very long messages to 60 chars with an ellipsis', () => {
    const long = 'x'.repeat(200);
    const out = normalizeErrorReason(long);
    expect(out.length).toBe(60);
    expect(out.endsWith('…')).toBe(true);
  });
});

describe('groupErrorsByStatus', () => {
  it('counts only status >= 400, sorted by count desc', () => {
    const rows = [
      { status: 200, error: null },
      { status: 404, error: 'missing' },
      { status: 500, error: 'boom' },
      { status: 500, error: 'boom2' },
    ];
    expect(groupErrorsByStatus(rows)).toEqual([
      { status: 500, count: 2 },
      { status: 404, count: 1 },
    ]);
  });
});

describe('groupErrorsByReason', () => {
  it('groups normalized reasons, sorted desc, capped to topN', () => {
    const rows = [
      { status: 500, error: 'no slots free on port 1' },
      { status: 500, error: 'no slots free on port 2' },
      { status: 404, error: 'model not found' },
      { status: 200, error: null }, // ignored (success)
    ];
    expect(groupErrorsByReason(rows, 8)).toEqual([
      { reason: 'no slots free on port #', count: 2 },
      { reason: 'model not found', count: 1 },
    ]);
  });
});
