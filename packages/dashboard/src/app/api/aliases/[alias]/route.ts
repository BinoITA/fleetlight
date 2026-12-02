import { NextRequest, NextResponse } from 'next/server';
import { getDb, logEvent } from '@/lib/db';

export async function DELETE(
  _req: NextRequest,
  { params }: { params: { alias: string } },
) {
  const alias = decodeURIComponent(params.alias);
  const db = getDb();
  const existing = db.prepare('SELECT target_model FROM model_aliases WHERE alias = ?').get(alias) as { target_model: string } | undefined;
  if (!existing) {
    return NextResponse.json({ ok: false, error: 'alias not found' }, { status: 404 });
  }
  db.prepare('DELETE FROM model_aliases WHERE alias = ?').run(alias);
  logEvent({ kind: 'alias.delete', target: alias, ok: true, payload: { targetModel: existing.target_model } });
  return NextResponse.json({ ok: true });
}
