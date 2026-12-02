import { NextRequest, NextResponse } from 'next/server';
import { getDb, logEvent } from '@/lib/db';

// Free-text operator notes for a machine ("the shared embeddings server on
// :8080 — don't crowd it out"). Pure documentation; nothing enforces them.
export async function PATCH(
  req: NextRequest,
  { params }: { params: { id: string } },
) {
  let body: { notes?: unknown };
  try { body = await req.json(); }
  catch { return NextResponse.json({ ok: false, error: 'invalid JSON body' }, { status: 400 }); }

  if (body.notes !== null && typeof body.notes !== 'string') {
    return NextResponse.json({ ok: false, error: 'notes must be a string or null' }, { status: 400 });
  }
  const notes = typeof body.notes === 'string' && body.notes.trim() ? body.notes : null;

  const db = getDb();
  const result = db.prepare('UPDATE machines SET notes = ? WHERE id = ?').run(notes, params.id);
  if (result.changes === 0) {
    return NextResponse.json({ ok: false, error: 'Machine not found' }, { status: 404 });
  }
  logEvent({ kind: 'machine.notes', machineId: params.id, ok: true });
  return NextResponse.json({ ok: true });
}
