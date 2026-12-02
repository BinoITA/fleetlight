import { NextRequest, NextResponse } from 'next/server';
import { getDb, logEvent } from '@/lib/db';

// Live SQLite reads; same reason as the list route.
export const dynamic = 'force-dynamic';

export async function GET(
  _req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const db = getDb();
    const { id } = params;

    const machine = db.prepare('SELECT * FROM machines WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!machine) {
      return NextResponse.json({ error: 'Machine not found' }, { status: 404 });
    }

    // Get latest metrics
    const latestMetrics = db.prepare(`
      SELECT * FROM metrics WHERE machine_id = ? ORDER BY timestamp DESC LIMIT 1
    `).get(id) as Record<string, unknown> | undefined;

    // Get backends
    const backends = db.prepare(`
      SELECT * FROM backends WHERE machine_id = ?
    `).all(id);

    // Get models
    const models = db.prepare(`
      SELECT m.*, b.type as backend_type, b.port as backend_port
      FROM models m LEFT JOIN backends b ON m.backend_id = b.id
      WHERE m.machine_id = ?
    `).all(id);

    return NextResponse.json({
      ...machine,
      // Map the snake_case fields the page reads (vpn_ip → vpnIp, lan_ip →
      // lanIp, boot_at → bootAt). The rest are single words, so the spread is fine.
      vpnIp: (machine.vpn_ip as string | null) || undefined,
      // Display only: shown in place of a loopback ip (lib/machineAddress.ts).
      lanIp: (machine.lan_ip as string | null) || undefined,
      bootAt: (machine.boot_at as string | null) || undefined,
      specs: machine.specs ? JSON.parse(machine.specs as string) : null,
      latestMetrics,
      backends,
      models,
    });
  } catch (err) {
    return NextResponse.json({ error: 'Failed to fetch machine' }, { status: 500 });
  }
}

// Remove a machine and all dependent rows. alert_state and other ON DELETE
// CASCADE tables follow automatically; the rest reference machines(id) without
// it, so we blast them explicitly inside a transaction.
export async function DELETE(
  _req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const db = getDb();
    const { id } = params;

    const existing = db.prepare('SELECT name FROM machines WHERE id = ?').get(id) as { name: string } | undefined;
    if (!existing) {
      return NextResponse.json({ error: 'Machine not found' }, { status: 404 });
    }

    const purge = db.transaction(() => {
      db.prepare('DELETE FROM metrics    WHERE machine_id = ?').run(id);
      db.prepare('DELETE FROM backends   WHERE machine_id = ?').run(id);
      db.prepare('DELETE FROM models     WHERE machine_id = ?').run(id);
      db.prepare('DELETE FROM events     WHERE machine_id = ?').run(id);
      db.prepare('DELETE FROM machines   WHERE id = ?').run(id);
    });
    purge();

    logEvent({ kind: 'machine.delete', target: existing.name, machineId: id, ok: true });
    return NextResponse.json({ status: 'deleted', id });
  } catch (err) {
    console.error('[api/machines/delete]', err);
    return NextResponse.json({ error: 'Failed to delete machine' }, { status: 500 });
  }
}
