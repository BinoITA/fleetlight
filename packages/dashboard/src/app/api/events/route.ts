import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';

export const dynamic = 'force-dynamic';

interface EventRow {
  id: number;
  kind: string;
  target: string | null;
  machine_id: string | null;
  ok: number;
  payload: string | null;
  created_at: string;
}

interface MachineNameRow {
  id: string;
  name: string;
}

export async function GET(req: NextRequest) {
  const limit = Math.min(500, Math.max(1, parseInt(req.nextUrl.searchParams.get('limit') || '100', 10)));
  const kind = req.nextUrl.searchParams.get('kind');
  const machineId = req.nextUrl.searchParams.get('machineId');

  const where: string[] = [];
  const args: (string | number)[] = [];
  if (kind) { where.push('kind LIKE ?'); args.push(`${kind}%`); }
  if (machineId) { where.push('machine_id = ?'); args.push(machineId); }
  const sql = `
    SELECT id, kind, target, machine_id, ok, payload, created_at
    FROM events
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY created_at DESC
    LIMIT ?
  `;
  args.push(limit);

  try {
    const db = getDb();
    const rows = db.prepare(sql).all(...args) as EventRow[];
    const machines = db.prepare('SELECT id, name FROM machines').all() as MachineNameRow[];
    const machineNameById = new Map(machines.map(m => [m.id, m.name]));

    const out = rows.map(r => ({
      id: r.id,
      kind: r.kind,
      target: r.target,
      machineId: r.machine_id,
      machineName: r.machine_id ? machineNameById.get(r.machine_id) ?? null : null,
      ok: r.ok === 1,
      payload: r.payload ? safeParse(r.payload) : null,
      createdAt: r.created_at,
    }));
    return NextResponse.json(out);
  } catch (err) {
    return NextResponse.json({ error: 'Failed to fetch events' }, { status: 500 });
  }
}

function safeParse(s: string): unknown {
  try { return JSON.parse(s); } catch { return s; }
}
