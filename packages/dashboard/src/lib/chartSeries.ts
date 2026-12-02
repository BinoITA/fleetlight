// Helpers that shape fleetlight's metric feeds for the bklit charts in
// components/charts. Never invent a value: a series without samples is left
// out, and a gap stays a gap unless the caller asks for fillSeries.

// The Overview's live window is sparse: each agent pushes on its own clock, so
// a point carries only the machines that reported in that tick, while bklit's
// line chart needs a number in every row. fillSeries carries each series' last
// sample forward and back-fills its first one (across the 10-minute window, so
// a machine that came online mid-window reads its first value before that).
// A key with no sample at all stays absent, so pass keysWithData() keys only.
export function fillSeries(
  rows: ReadonlyArray<Record<string, unknown>>,
  keys: readonly string[],
): Record<string, number>[] {
  const last: Record<string, number> = {};
  for (const k of keys) {
    const first = rows.find(r => typeof r[k] === 'number')?.[k];
    if (typeof first === 'number') last[k] = first;
  }
  return rows.map(r => {
    const out: Record<string, number> = {};
    for (const k of keys) {
      const v = r[k];
      if (typeof v === 'number') last[k] = v;
      if (k in last) out[k] = last[k];
    }
    return out;
  });
}

// The keys with at least one numeric value (0 counts), in the order given —
// e.g. drops the Macs from a GPU % chart, where they report null.
export function keysWithData(rows: ReadonlyArray<Record<string, unknown>>, keys: readonly string[]): string[] {
  return keys.filter(k => rows.some(r => typeof r[k] === 'number'));
}

// Client-side twin of lib/db.ts tsToMs (which can't be imported in the
// browser): SQLite's CURRENT_TIMESTAMP writes 'YYYY-MM-DD HH:MM:SS' in UTC
// with no Z, which `new Date()` would read as local time.
export function dbTimestampToDate(ts: string): Date {
  const isoUtc = /[zZ]|[+-]\d\d:?\d\d$/.test(ts) ? ts : `${ts.replace(' ', 'T')}Z`;
  return new Date(isoUtc);
}

// dbTimestampToDate in ms, or null for a missing or unparseable time (a
// machine with no metrics yet, an agent that sent no boot time).
export function dbTimestampToMs(ts: string | null | undefined): number | null {
  if (!ts) return null;
  const ms = dbTimestampToDate(ts).getTime();
  return Number.isNaN(ms) ? null : ms;
}

// The Overview's live feed labels points with a bare 'HH:MM:SS' (browser or
// server local time, last ~10 min). bklit's time axis needs a Date: put it on
// `now`'s day, or the day before when that would land more than a minute in
// the future — a window that spans midnight.
export function clockTimeToDate(time: string, now: Date): Date {
  const [h, m, s] = time.split(':').map(Number);
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m, s);
  if (d.getTime() > now.getTime() + 60_000) d.setDate(d.getDate() - 1);
  return d;
}

// The Overview's System Load history is time-boxed, not a fixed count: its
// points are one per live update (~5 s) or, from the backfill, one per agent
// push (several per 5 s), so a count would mean a different span for each.
// Returned in time order: the backfill carries the server's clock and live
// points the browser's, so a skew between the two would otherwise interleave them.
export function trimToWindow<T extends { time: string }>(points: T[], now: Date, windowMs: number): T[] {
  const from = now.getTime() - windowMs;
  return points
    .map(p => ({ p, ms: clockTimeToDate(p.time, now).getTime() }))
    .filter(x => x.ms >= from)
    .sort((a, b) => a.ms - b.ms)
    .map(x => x.p);
}

// Y domain for % charts (bklit LineChart / AreaChart `yDomain`). One shared
// constant, so its reference is stable across re-renders.
export const PCT_DOMAIN: [number, number] = [0, 100];

// /api/metrics/recent answers after the first live update has usually landed.
// Keep the backfill points older than the first live point, then the live
// ones, so neither replaces the other (it used to: whichever came first won).
export function mergeBackfill<T extends { time: string }>(backfill: T[], live: T[], now: Date, windowMs: number): T[] {
  const firstLive = live[0] ? clockTimeToDate(live[0].time, now).getTime() : Infinity;
  const older = backfill.filter(p => clockTimeToDate(p.time, now).getTime() < firstLive);
  return trimToWindow([...older, ...live], now, windowMs);
}
