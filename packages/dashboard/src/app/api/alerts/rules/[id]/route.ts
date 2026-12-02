import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';

export const dynamic = 'force-dynamic';

export async function PATCH(
  req: NextRequest,
  { params }: { params: { id: string } },
) {
  const id = parseInt(params.id, 10);
  if (!id) return NextResponse.json({ error: 'invalid id' }, { status: 400 });

  const body = await req.json().catch(() => ({}));
  const updates: string[] = [];
  const values: (string | number | null)[] = [];

  if (body.threshold !== undefined) {
    const v = body.threshold === null ? null : Number(body.threshold);
    if (v != null && !Number.isFinite(v)) return NextResponse.json({ error: 'threshold must be a number' }, { status: 400 });
    updates.push('threshold = ?');
    values.push(v);
  }
  if (body.comparison !== undefined) {
    if (body.comparison !== null && body.comparison !== 'gte' && body.comparison !== 'lte') {
      return NextResponse.json({ error: "comparison must be 'gte', 'lte', or null" }, { status: 400 });
    }
    updates.push('comparison = ?');
    values.push(body.comparison);
  }
  if (body.sustainedSeconds !== undefined) {
    const v = Math.max(0, Math.floor(Number(body.sustainedSeconds)));
    if (!Number.isFinite(v)) return NextResponse.json({ error: 'sustainedSeconds must be a number' }, { status: 400 });
    updates.push('sustained_seconds = ?');
    values.push(v);
  }
  if (body.enabled !== undefined) {
    updates.push('enabled = ?');
    values.push(body.enabled ? 1 : 0);
  }

  if (updates.length === 0) return NextResponse.json({ error: 'no fields to update' }, { status: 400 });

  updates.push('updated_at = ?');
  values.push(new Date().toISOString());
  values.push(id);

  try {
    const db = getDb();
    db.prepare(`UPDATE alert_rules SET ${updates.join(', ')} WHERE id = ?`).run(...values);
    const updated = db.prepare('SELECT * FROM alert_rules WHERE id = ?').get(id);
    return NextResponse.json(updated);
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}
