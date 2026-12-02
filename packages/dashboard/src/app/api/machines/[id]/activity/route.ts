import { NextRequest, NextResponse } from 'next/server';
import { getDb, tsToMs } from '@/lib/db';

export const dynamic = 'force-dynamic';

// GET /api/machines/[id]/activity?hours=24 (capped at 168)
//
// Merged, time-descending activity feed for one machine:
//   - events rows (profile saves, launches, actions, …) — 30-day retention
//   - alert firings (alert_state.fired_at within range, joined to alert_rules)
//
// Normalized shape: { ts, source: 'event' | 'alert', kind, ok, summary, detail? }
//
// Timestamp hazard: events.created_at comes from CURRENT_TIMESTAMP ('YYYY-MM-DD
// HH:MM:SS', no Z) while app-written timestamps are full ISO. We compare in SQL
// via datetime() (which normalizes both) and convert with tsToMs for the JSON ts.

interface ActivityItem {
  ts: string; // ISO with Z
  source: 'event' | 'alert';
  kind: string;
  ok: boolean;
  summary: string;
  detail?: string;
}

interface EventRow {
  kind: string;
  target: string | null;
  ok: number;
  payload: string | null;
  created_at: string;
}

interface AlertRow {
  fired_at: string;
  context: string | null;
  kind: string;
  threshold: number | null;
  comparison: string | null;
}

const MAX_ROWS = 200;

function isoFromDbTs(ts: string): string {
  const ms = tsToMs(ts);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : ts;
}

export async function GET(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  const machineId = params.id;
  const hoursRaw = parseInt(req.nextUrl.searchParams.get('hours') ?? '24', 10);
  const hours = Number.isInteger(hoursRaw) && hoursRaw > 0 ? Math.min(hoursRaw, 168) : 24;

  const db = getDb();
  // Cutoff in SQLite datetime() format so it compares cleanly against both
  // CURRENT_TIMESTAMP-style and ISO-with-Z column values once wrapped in datetime().
  const cutoffIso = new Date(Date.now() - hours * 3600 * 1000).toISOString();

  const eventRows = db.prepare(`
    SELECT kind, target, ok, payload, created_at
    FROM events
    WHERE machine_id = ?
      AND datetime(created_at) >= datetime(?)
    ORDER BY datetime(created_at) DESC
    LIMIT ?
  `).all(machineId, cutoffIso, MAX_ROWS) as EventRow[];

  const alertRows = db.prepare(`
    SELECT s.fired_at, s.context, r.kind, r.threshold, r.comparison
    FROM alert_state s
    JOIN alert_rules r ON r.id = s.rule_id
    WHERE s.machine_id = ?
      AND s.fired_at IS NOT NULL
      AND datetime(s.fired_at) >= datetime(?)
    ORDER BY datetime(s.fired_at) DESC
    LIMIT ?
  `).all(machineId, cutoffIso, MAX_ROWS) as AlertRow[];

  const items: ActivityItem[] = [];

  for (const e of eventRows) {
    let detail: string | undefined;
    if (e.payload) {
      // Payload is free-form JSON-ish text; surface it raw (truncated) — the UI
      // shows it as a secondary line, not something we need to parse here.
      detail = e.payload.length > 300 ? `${e.payload.slice(0, 300)}…` : e.payload;
    }
    items.push({
      ts: isoFromDbTs(e.created_at),
      source: 'event',
      kind: e.kind,
      ok: e.ok === 1,
      summary: e.target ? `${e.kind} · ${e.target}` : e.kind,
      ...(detail ? { detail } : {}),
    });
  }

  for (const a of alertRows) {
    const thresholdPart = a.threshold != null
      ? ` (${a.comparison ?? '>'} ${a.threshold})`
      : '';
    items.push({
      ts: isoFromDbTs(a.fired_at),
      source: 'alert',
      kind: a.kind,
      ok: false, // a firing is by definition a problem signal
      summary: `alert fired: ${a.kind}${thresholdPart}`,
      ...(a.context ? { detail: a.context } : {}),
    });
  }

  items.sort((x, y) => tsToMs(y.ts) - tsToMs(x.ts));

  return NextResponse.json(items.slice(0, MAX_ROWS));
}
