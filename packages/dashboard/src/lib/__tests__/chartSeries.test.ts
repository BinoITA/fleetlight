import { describe, it, expect } from 'vitest';
import { clockTimeToDate, dbTimestampToDate, dbTimestampToMs, fillSeries, keysWithData, mergeBackfill, trimToWindow } from '../chartSeries';
import { niceYDomain, resolveTimeSeriesYDomain } from '@/components/charts/y-domain-utils';
import { hmsTimeFmt, pickTimeFormats, shortDateFmt, shortDateTimeFmt, weekdayDateFmt, weekdayDateTimeFmt } from '@/components/charts/chart-formatters';

// Shaped like real /api/metrics/recent output: each agent pushes on its own
// clock, so a point carries only the machines that reported in that tick.
const rows = [
  { time: '15:27:22', 'Mac Studio CPU': 7 },
  { time: '15:27:27', 'Edge Node CPU': 6, 'GPU Box 2 GPU': 0 },
  { time: '15:27:32', 'Mac Studio CPU': 12 },
  { time: '15:27:37', 'Edge Node CPU': 5 },
];
const keys = ['Mac Studio CPU', 'Edge Node CPU', 'GPU Box 2 GPU'];

describe('fillSeries', () => {
  it('carries each series forward so every row has every key', () => {
    const out = fillSeries(rows, keys);
    expect(out.map(r => r['Mac Studio CPU'])).toEqual([7, 7, 12, 12]);
    expect(out.every(r => keys.every(k => typeof r[k] === 'number'))).toBe(true);
  });

  it('back-fills the first sample before it (a live window the series spans)', () => {
    expect(fillSeries(rows, keys).map(r => r['Edge Node CPU'])).toEqual([6, 6, 6, 5]);
  });

  it('keeps a real 0 instead of treating it as missing', () => {
    expect(fillSeries([{ a: 5 }, { a: 0 }, {}], ['a']).map(r => r.a)).toEqual([5, 0, 0]);
    expect(fillSeries(rows, keys).map(r => r['GPU Box 2 GPU'])).toEqual([0, 0, 0, 0]);
  });

  it('skips nulls and non-numbers like missing values', () => {
    expect(fillSeries([{ a: 3 }, { a: null }, { a: 'x' }, { a: 4 }], ['a']).map(r => r.a)).toEqual([3, 3, 3, 4]);
  });

  it('never invents a value for a series with no samples (a Mac has no GPU %)', () => {
    const out = fillSeries(rows, ['Mac Studio GPU']);
    expect(out.every(r => !('Mac Studio GPU' in r))).toBe(true);
  });

  it('returns no rows for no input', () => {
    expect(fillSeries([], keys)).toEqual([]);
  });
});

describe('keysWithData', () => {
  // /api/analytics/hardware on the GPU % tab: Macs report gpuPct null.
  const hw = [
    { t: 1, 'gpu-box-1': 3, 'mac-studio': null, 'gpu-box-3': null },
    { t: 2, 'gpu-box-1': 0, 'mac-studio': null, 'gpu-box-3': 85 },
  ];

  it('keeps series with at least one number, 0 included, in the given order', () => {
    expect(keysWithData(hw, ['gpu-box-3', 'mac-studio', 'gpu-box-1'])).toEqual(['gpu-box-3', 'gpu-box-1']);
  });

  it('drops a series that is null or absent everywhere', () => {
    expect(keysWithData(hw, ['mac-studio', 'gateway-box'])).toEqual([]);
  });
});

describe('dbTimestampToDate', () => {
  it("reads SQLite CURRENT_TIMESTAMP ('YYYY-MM-DD HH:MM:SS', no Z) as UTC", () => {
    expect(dbTimestampToDate('2026-02-03 14:11:48').toISOString()).toBe('2026-02-03T14:11:48.000Z');
  });

  it('leaves a full ISO string with Z as it is', () => {
    expect(dbTimestampToDate('2026-02-03T14:11:48.123Z').toISOString()).toBe('2026-02-03T14:11:48.123Z');
  });

  it('respects an explicit offset', () => {
    expect(dbTimestampToDate('2026-02-03T15:11:48+01:00').toISOString()).toBe('2026-02-03T14:11:48.000Z');
  });
});

// Moved from fleetView's parseTimestamp (the Machines table's last seen, boot
// time and agent code time), which now reuses this helper.
describe('dbTimestampToMs', () => {
  it('reads ISO and SQLite UTC times, and gives null otherwise', () => {
    expect(dbTimestampToMs('2026-11-19T10:00:00.000Z')).toBe(Date.parse('2026-11-19T10:00:00.000Z'));
    // SQLite CURRENT_TIMESTAMP: UTC without a zone.
    expect(dbTimestampToMs('2026-11-19 10:00:00')).toBe(Date.parse('2026-11-19T10:00:00Z'));
    expect(dbTimestampToMs(undefined)).toBeNull();
    expect(dbTimestampToMs(null)).toBeNull();
    expect(dbTimestampToMs('')).toBeNull();
    expect(dbTimestampToMs('not a time')).toBeNull();
  });

  it('reads a zone-less ISO time as UTC and keeps an explicit offset, as dbTimestampToDate does', () => {
    // parseTimestamp read this one as browser-local time.
    expect(dbTimestampToMs('2026-11-19T10:00:00')).toBe(Date.parse('2026-11-19T10:00:00Z'));
    expect(dbTimestampToMs('2026-11-19T11:00:00+01:00')).toBe(Date.parse('2026-11-19T10:00:00Z'));
  });
});

describe('clockTimeToDate', () => {
  const now = new Date(2026, 1, 3, 15, 30, 0);

  it("puts an HH:MM:SS from the live feed on today's date", () => {
    expect(clockTimeToDate('15:27:22', now)).toEqual(new Date(2026, 1, 3, 15, 27, 22));
  });

  it('puts a time later than now on the previous day (window across midnight)', () => {
    const justAfterMidnight = new Date(2026, 1, 4, 0, 2, 0);
    expect(clockTimeToDate('23:58:45', justAfterMidnight)).toEqual(new Date(2026, 1, 3, 23, 58, 45));
    expect(clockTimeToDate('00:01:10', justAfterMidnight)).toEqual(new Date(2026, 1, 4, 0, 1, 10));
  });

  it("reads the '24:MM:SS' some engines print for 00:MM:SS with hour12:false", () => {
    const justAfterMidnight = new Date(2026, 1, 4, 0, 6, 0);
    expect(clockTimeToDate('24:05:03', justAfterMidnight)).toEqual(new Date(2026, 1, 4, 0, 5, 3));
  });

  it('tolerates a point a few seconds ahead of the browser clock', () => {
    expect(clockTimeToDate('15:30:20', now)).toEqual(new Date(2026, 1, 3, 15, 30, 20));
  });
});

// The vendored bklit charts label points by data density (local patch in
// components/charts/chart-formatters.ts, used by the axis pill and the tooltip title).
describe('pickTimeFormats', () => {
  const H = 3600 * 1000;

  it('clock time for a live window (Overview System Load, machine page 1h)', () => {
    expect(pickTimeFormats(10 * 60 * 1000, 120)).toEqual({ label: hmsTimeFmt, title: hmsTimeFmt });
    expect(pickTimeFormats(24 * H, 289)).toEqual({ label: hmsTimeFmt, title: hmsTimeFmt });
  });

  it('date + time for dense multi-day series (Hardware 15-min buckets over 7 days)', () => {
    expect(pickTimeFormats(7 * 24 * H, 673)).toEqual({ label: shortDateTimeFmt, title: weekdayDateTimeFmt });
  });

  it('dates only for daily data (gateway latency per day)', () => {
    expect(pickTimeFormats(24 * H, 2)).toEqual({ label: shortDateFmt, title: weekdayDateFmt });
    expect(pickTimeFormats(6 * 24 * H, 7)).toEqual({ label: shortDateFmt, title: weekdayDateFmt });
  });

  it('dates for a single point', () => {
    expect(pickTimeFormats(0, 1)).toEqual({ label: shortDateFmt, title: weekdayDateFmt });
  });

  it('formats date + time without seconds', () => {
    const d = new Date(2026, 0, 28, 14, 30, 0);
    expect(shortDateTimeFmt.format(d)).toBe('Jan 28, 14:30');
    expect(weekdayDateTimeFmt.format(d)).toBe('Wed, Jan 28, 14:30');
  });
});

// Local patch in components/charts/y-domain-utils.ts: a fixed y domain for
// % charts (LineChart / AreaChart `yDomain` prop).
describe('resolveTimeSeriesYDomain', () => {
  const load = [{ a: 3 }, { a: 100 }];

  it('auto-scales to max + 10 %, which nice() rounds to a 120 % top line', () => {
    const [lo, hi] = resolveTimeSeriesYDomain(load, ['a'], undefined);
    expect(lo).toBe(0);
    expect(hi).toBeCloseTo(110);
    expect(niceYDomain(resolveTimeSeriesYDomain(load, ['a'], undefined))).toEqual([0, 120]);
  });

  it('a fixed domain wins over the data and survives nice()', () => {
    expect(resolveTimeSeriesYDomain([{ a: 3 }], ['a'], undefined, [0, 100])).toEqual([0, 100]);
    expect(niceYDomain(resolveTimeSeriesYDomain(load, ['a'], undefined, [0, 100]))).toEqual([0, 100]);
  });

  it('a fixed domain also wins over yScaleDomainMax', () => {
    expect(resolveTimeSeriesYDomain(load, ['a'], 500, [0, 100])).toEqual([0, 100]);
  });
});

// Overview System Load: /api/metrics/recent (10 min, one sparse point per
// agent push) backfills under the live points (one per update, every ~5 s).
describe('mergeBackfill / trimToWindow', () => {
  const now = new Date(2026, 1, 3, 16, 30, 0);
  const TEN_MIN = 10 * 60_000;
  const p = (time: string, v = 1) => ({ time, 'Mac Studio CPU': v });

  it('keeps the whole backfill when it lands first', () => {
    const backfill = [p('16:21:00'), p('16:25:00'), p('16:29:55')];
    expect(mergeBackfill(backfill, [], now, TEN_MIN)).toEqual(backfill);
  });

  it('puts the backfill under live points that landed first (the race)', () => {
    const backfill = [p('16:21:00', 1), p('16:25:00', 2), p('16:29:58', 3)];
    const live = [p('16:29:57', 9), p('16:30:00', 10)];
    expect(mergeBackfill(backfill, live, now, TEN_MIN).map(x => x.time))
      .toEqual(['16:21:00', '16:25:00', '16:29:57', '16:30:00']);
  });

  it('drops backfill points at or after the first live point (no duplicates)', () => {
    const merged = mergeBackfill([p('16:29:57', 1)], [p('16:29:57', 2)], now, TEN_MIN);
    expect(merged).toEqual([p('16:29:57', 2)]);
  });

  it('trims to the window, oldest first', () => {
    const pts = [p('16:19:59'), p('16:20:00'), p('16:29:00')];
    expect(trimToWindow(pts, now, TEN_MIN).map(x => x.time)).toEqual(['16:20:00', '16:29:00']);
  });

  it('returns points in time order even when the two clocks disagree', () => {
    // Backfill stamped by the server clock, live points by a browser 3 s behind.
    const pts = [p('16:29:50', 1), p('16:29:58', 2), p('16:29:55', 3), p('16:30:00', 4)];
    expect(trimToWindow(pts, now, TEN_MIN).map(x => x.time)).toEqual(['16:29:50', '16:29:55', '16:29:58', '16:30:00']);
  });

  it('keeps a window that spans midnight', () => {
    const justAfter = new Date(2026, 1, 4, 0, 3, 0);
    const pts = [p('23:52:00'), p('23:58:00'), p('00:02:30')];
    expect(trimToWindow(pts, justAfter, TEN_MIN).map(x => x.time)).toEqual(['23:58:00', '00:02:30']);
  });
});
