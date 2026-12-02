import { NextRequest, NextResponse } from 'next/server';
import { getDb, logEvent } from '@/lib/db';

// Expected endpoints — desired-state declarations. The alert evaluator fires
// `endpoint_missing` when an enabled row has no live model_instances match
// while the machine is online. Managed from the machine detail page.

export const dynamic = 'force-dynamic';

export async function GET(
  _req: NextRequest,
  { params }: { params: { id: string } },
) {
  const db = getDb();
  const rows = db.prepare(`
    SELECT ee.port, ee.label, ee.enabled,
           EXISTS(
             SELECT 1 FROM model_instances mi
             WHERE mi.machine_id = ee.machine_id AND mi.port = ee.port AND mi.gone_at IS NULL
           ) AS live
    FROM expected_endpoints ee
    WHERE ee.machine_id = ?
    ORDER BY ee.port
  `).all(params.id) as Array<{ port: number; label: string; enabled: number; live: number }>;
  return NextResponse.json(rows.map(r => ({
    port: r.port,
    label: r.label,
    enabled: r.enabled === 1,
    live: r.live === 1,
  })));
}

// Upsert an expectation for (machine, port).
export async function POST(
  req: NextRequest,
  { params }: { params: { id: string } },
) {
  let body: { port?: unknown; label?: unknown; enabled?: unknown };
  try { body = await req.json(); }
  catch { return NextResponse.json({ ok: false, error: 'invalid JSON body' }, { status: 400 }); }

  const port = typeof body.port === 'number' ? Math.trunc(body.port) : NaN;
  const label = typeof body.label === 'string' ? body.label.trim() : '';
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return NextResponse.json({ ok: false, error: 'port must be 1-65535' }, { status: 400 });
  }
  if (!label) {
    return NextResponse.json({ ok: false, error: 'label is required — say what should be serving here' }, { status: 400 });
  }

  const db = getDb();
  const machine = db.prepare('SELECT 1 FROM machines WHERE id = ?').get(params.id);
  if (!machine) return NextResponse.json({ ok: false, error: 'Machine not found' }, { status: 404 });

  db.prepare(`
    INSERT INTO expected_endpoints (machine_id, port, label, enabled)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(machine_id, port) DO UPDATE SET label = excluded.label, enabled = excluded.enabled
  `).run(params.id, port, label, body.enabled === false ? 0 : 1);
  logEvent({ kind: 'expected_endpoint.save', machineId: params.id, target: String(port), ok: true, payload: { label } });
  return NextResponse.json({ ok: true });
}

// DELETE ?port=8000 — drop the expectation (also resolves any active alert on
// the next evaluator tick, since the candidate stops being emitted).
export async function DELETE(
  req: NextRequest,
  { params }: { params: { id: string } },
) {
  const port = parseInt(req.nextUrl.searchParams.get('port') ?? '', 10);
  if (!Number.isInteger(port)) {
    return NextResponse.json({ ok: false, error: 'port query param required' }, { status: 400 });
  }
  const db = getDb();
  const result = db.prepare('DELETE FROM expected_endpoints WHERE machine_id = ? AND port = ?').run(params.id, port);
  if (result.changes === 0) {
    return NextResponse.json({ ok: false, error: 'expectation not found' }, { status: 404 });
  }
  logEvent({ kind: 'expected_endpoint.delete', machineId: params.id, target: String(port), ok: true });
  return NextResponse.json({ ok: true });
}
