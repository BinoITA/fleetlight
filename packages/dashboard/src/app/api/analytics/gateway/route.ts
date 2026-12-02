import { NextRequest, NextResponse } from 'next/server';
import { getDb, tsToMs } from '@/lib/db';
import { percentile } from '@/lib/analytics/percentile';
import { groupErrorsByStatus, groupErrorsByReason } from '@/lib/analytics/gatewayErrors';

// Aggregated /v1/* gateway usage stats. Powers the API Gateway section of
// /analytics. Reads from `gateway_requests` which is written best-effort by
// the gateway route on every call (7-day retention).
//
// Query: ?days=N (default 7, clamped to 1..30)
//
// Response shape:
//   totals: { requests, successRate, p50DurationMs, p95DurationMs, totalBytesOut }
//   byDay:    [{ day: 'YYYY-MM-DD', requests, errors, p50Ms, p95Ms }, ...]
//   byModel:  [{ model, requests, avgDurationMs, p50Ms, p95Ms, errors }, ...]
//   byMachine:[{ machineId, machineName, requests, avgDurationMs }, ...]
//   recentErrors: [{ ts, model, status, error }, ...]  (top 20)
//   errorRateSeries: [{ t, requests, errors, errorRate }, ...]
//     time-bucketed (1h for ≤7d windows, 6h beyond), t = bucket start ms epoch

interface DayRow {
  day: string;
  requests: number;
  errors: number;
  ms_list: number[];
}
interface ModelRow {
  model: string;
  requests: number;
  errors: number;
  ms_list: number[];
  ttfb_list: number[];
}


export async function GET(req: NextRequest) {
  const daysRaw = parseInt(req.nextUrl.searchParams.get('days') || '7', 10);
  const days = Math.max(1, Math.min(30, isNaN(daysRaw) ? 7 : daysRaw));
  const since = `-${days} days`;

  const db = getDb();

  // One pass: pull every row in the window. With 7-day retention and typical
  // small-fleet volumes (a few k calls/day at most), this is sub-100ms. If volumes
  // ever grow we can move to materialized rollups.
  const rows = db.prepare(`
    SELECT
      ts, model, machine_id, backend, status, duration_ms, ttfb_ms, bytes_out, error
    FROM gateway_requests
    WHERE datetime(ts) >= datetime('now', ?)
    ORDER BY ts ASC
  `).all(since) as {
    ts: string;
    model: string;
    machine_id: string | null;
    backend: string | null;
    status: number;
    duration_ms: number;
    ttfb_ms: number | null;
    bytes_out: number | null;
    error: string | null;
  }[];

  // Totals
  const totalRequests = rows.length;
  const okRows = rows.filter(r => r.status >= 200 && r.status < 400);
  const successRate = totalRequests > 0 ? okRows.length / totalRequests : 1;
  const allMs = [...rows.map(r => r.duration_ms)].sort((a, b) => a - b);
  const p50DurationMs = percentile(allMs, 0.5);
  const p95DurationMs = percentile(allMs, 0.95);
  const ttfbSorted = rows
    .map(r => r.ttfb_ms)
    .filter((v): v is number => typeof v === 'number')
    .sort((a, b) => a - b);
  const ttfbP50Ms = percentile(ttfbSorted, 0.5);
  const ttfbP95Ms = percentile(ttfbSorted, 0.95);
  const errorsByStatus = groupErrorsByStatus(rows);
  const errorsByReason = groupErrorsByReason(rows);
  const totalBytesOut = rows.reduce((s, r) => s + (r.bytes_out ?? 0), 0);

  // byDay (UTC day boundary — matches existing usage analytics behavior)
  const byDayMap = new Map<string, DayRow>();
  for (const r of rows) {
    const day = (r.ts.split('T')[0] || r.ts.split(' ')[0]).slice(0, 10);
    const entry = byDayMap.get(day) ?? { day, requests: 0, errors: 0, ms_list: [] };
    entry.requests++;
    if (r.status >= 400) entry.errors++;
    entry.ms_list.push(r.duration_ms);
    byDayMap.set(day, entry);
  }
  const byDay = Array.from(byDayMap.values())
    .sort((a, b) => a.day.localeCompare(b.day))
    .map(d => {
      const sorted = d.ms_list.slice().sort((a, b) => a - b);
      return {
        day: d.day,
        requests: d.requests,
        errors: d.errors,
        p50Ms: percentile(sorted, 0.5),
        p95Ms: percentile(sorted, 0.95),
      };
    });

  // byModel (top 20 by request count). The gateway writes placeholder model
  // names like "(invalid-json)" and "(missing)" for requests that never had
  // a real model field — those belong in Recent Errors, not Top Models.
  // They're still counted in totals and recentErrors.
  const byModelMap = new Map<string, ModelRow>();
  for (const r of rows) {
    if (r.model.startsWith('(') && r.model.endsWith(')')) continue;
    const e = byModelMap.get(r.model) ?? { model: r.model, requests: 0, errors: 0, ms_list: [], ttfb_list: [] };
    e.requests++;
    if (r.status >= 400) e.errors++;
    e.ms_list.push(r.duration_ms);
    if (typeof r.ttfb_ms === 'number') e.ttfb_list.push(r.ttfb_ms);
    byModelMap.set(r.model, e);
  }
  const byModel = Array.from(byModelMap.values())
    .sort((a, b) => b.requests - a.requests)
    .slice(0, 20)
    .map(m => {
      const sorted = m.ms_list.slice().sort((a, b) => a - b);
      const sum = sorted.reduce((s, v) => s + v, 0);
      const ttfbSortedModel = m.ttfb_list.slice().sort((a, b) => a - b);
      return {
        model: m.model,
        requests: m.requests,
        errors: m.errors,
        avgDurationMs: m.requests > 0 ? Math.round(sum / m.requests) : 0,
        p50Ms: percentile(sorted, 0.5),
        p95Ms: percentile(sorted, 0.95),
        ttfbP50Ms: percentile(ttfbSortedModel, 0.5),
        ttfbP95Ms: percentile(ttfbSortedModel, 0.95),
      };
    });

  // byMachine — JOIN against machines for the friendly name. We filter rows
  // where machine_id IS NULL: those are pre-routing failures (404 model not
  // found, 400 bad body) that never reached a machine, so attributing them
  // to a "(unknown)" pseudo-machine is misleading. They're still counted in
  // totals and byModel.
  const byMachineRaw = db.prepare(`
    SELECT
      gr.machine_id AS machineId,
      COALESCE(m.name, gr.machine_id) AS machineName,
      COUNT(*) AS requests,
      AVG(gr.duration_ms) AS avgDurationMs,
      SUM(CASE WHEN gr.status >= 400 THEN 1 ELSE 0 END) AS errors
    FROM gateway_requests gr
    LEFT JOIN machines m ON m.id = gr.machine_id
    WHERE datetime(gr.ts) >= datetime('now', ?)
      AND gr.machine_id IS NOT NULL
    GROUP BY gr.machine_id
    ORDER BY requests DESC
  `).all(since) as {
    machineId: string | null;
    machineName: string;
    requests: number;
    avgDurationMs: number;
    errors: number;
  }[];
  const byMachine = byMachineRaw.map(m => ({
    ...m,
    avgDurationMs: Math.round(m.avgDurationMs ?? 0),
  }));

  // errorRateSeries — time-bucketed error-rate trend. Errors use the same
  // status >= 400 definition as the rest of this route. Bucket size scales
  // with the window so charts stay at ~120-170 points max. `ts` is
  // app-written ISO-with-Z, so go through tsToMs rather than string slicing.
  const bucketMs = (days <= 7 ? 1 : 6) * 3600 * 1000;
  const seriesMap = new Map<number, { requests: number; errors: number }>();
  for (const r of rows) {
    const ms = tsToMs(r.ts);
    if (!ms) continue;
    const t = Math.floor(ms / bucketMs) * bucketMs;
    const e = seriesMap.get(t) ?? { requests: 0, errors: 0 };
    e.requests++;
    if (r.status >= 400) e.errors++;
    seriesMap.set(t, e);
  }
  const errorRateSeries = Array.from(seriesMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([t, e]) => ({
      t,
      requests: e.requests,
      errors: e.errors,
      errorRate: e.requests > 0 ? Number((e.errors / e.requests).toFixed(4)) : 0,
    }));

  // Recent errors — last 20 status>=400 rows, useful for at-a-glance triage
  const recentErrors = db.prepare(`
    SELECT ts, model, status, error
    FROM gateway_requests
    WHERE status >= 400 AND datetime(ts) >= datetime('now', ?)
    ORDER BY ts DESC
    LIMIT 20
  `).all(since) as { ts: string; model: string; status: number; error: string | null }[];

  return NextResponse.json({
    totals: {
      requests: totalRequests,
      successRate: Number(successRate.toFixed(4)),
      p50DurationMs,
      p95DurationMs,
      ttfbP50Ms,
      ttfbP95Ms,
      totalBytesOut,
    },
    byDay,
    byModel,
    byMachine,
    errorsByStatus,
    errorsByReason,
    recentErrors,
    errorRateSeries,
  });
}
