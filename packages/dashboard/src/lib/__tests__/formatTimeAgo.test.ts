import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatTimeAgo } from '../hooks';

// The Machines table's "Last seen" now uses this shared helper (it had its own
// copy), so the database-time parsing it relied on is pinned here.
describe('formatTimeAgo', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-19T10:00:00.000Z'));
  });
  afterEach(() => { vi.useRealTimers(); });

  it('reads SQLite CURRENT_TIMESTAMP (no zone) as UTC, not as local time', () => {
    expect(formatTimeAgo('2026-11-19 09:59:48')).toBe('12s ago');
    expect(formatTimeAgo('2026-11-19 09:57:00')).toBe('3m ago');
  });

  it('reads ISO times with a zone as given', () => {
    expect(formatTimeAgo('2026-11-19T09:59:58.000Z')).toBe('just now');
    expect(formatTimeAgo('2026-11-19T10:00:00+02:00')).toBe('2h ago');
    expect(formatTimeAgo('2026-11-17T10:00:00.000Z')).toBe('2d ago');
  });
});
