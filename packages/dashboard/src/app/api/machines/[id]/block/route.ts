import { NextRequest, NextResponse } from 'next/server';
import { getDb, logEvent } from '@/lib/db';

// Block a machine permanently: insert into blocked_machines (which is consulted
// at /api/agents/register) and then delete the row + dependents. Combining the
// two so the UI button is atomic — half-blocked / half-deleted states would
// just confuse the operator.
export async function POST(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const db = getDb();
    const { id } = params;
    const body = await req.json().catch(() => ({})) as { reason?: string };

    const existing = db.prepare('SELECT name FROM machines WHERE id = ?').get(id) as { name: string } | undefined;
    if (!existing) {
      return NextResponse.json({ error: 'Machine not found' }, { status: 404 });
    }

    const block = db.transaction(() => {
      db.prepare(`
        INSERT INTO blocked_machines (machine_id, hostname, reason)
        VALUES (?, ?, ?)
        ON CONFLICT(machine_id) DO UPDATE SET
          hostname = excluded.hostname,
          reason = excluded.reason,
          blocked_at = CURRENT_TIMESTAMP
      `).run(id, existing.name, body.reason || null);

      // Same purge as DELETE /api/machines/[id] — keep them in lockstep.
      db.prepare('DELETE FROM metrics    WHERE machine_id = ?').run(id);
      db.prepare('DELETE FROM backends   WHERE machine_id = ?').run(id);
      db.prepare('DELETE FROM models     WHERE machine_id = ?').run(id);
      db.prepare('DELETE FROM events     WHERE machine_id = ?').run(id);
      db.prepare('DELETE FROM machines   WHERE id = ?').run(id);
    });
    block();

    logEvent({ kind: 'machine.block', target: existing.name, machineId: id, ok: true, payload: { reason: body.reason } });
    return NextResponse.json({ status: 'blocked', id, hostname: existing.name });
  } catch (err) {
    console.error('[api/machines/block]', err);
    return NextResponse.json({ error: 'Failed to block machine' }, { status: 500 });
  }
}

// DELETE clears the block — operator changed their mind. Idempotent.
export async function DELETE(
  _req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const db = getDb();
    db.prepare('DELETE FROM blocked_machines WHERE machine_id = ?').run(params.id);
    return NextResponse.json({ status: 'unblocked', id: params.id });
  } catch (err) {
    return NextResponse.json({ error: 'Failed to unblock' }, { status: 500 });
  }
}
