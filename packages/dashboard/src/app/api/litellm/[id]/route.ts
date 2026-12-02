import { NextRequest, NextResponse } from 'next/server';
import { getDb, logEvent } from '@/lib/db';
import { clearStatus, getStatus, listGateways, refreshGateway } from '@/lib/litellm/probe';
import { parseSiteInput } from '@/lib/siteInput';

export const dynamic = 'force-dynamic';

const parseId = (raw: string): number | null => (/^\d+$/.test(raw) ? parseInt(raw, 10) : null);

export async function GET(_req: NextRequest, { params }: { params: { id: string } }) {
  const id = parseId(params.id);
  const gateway = id !== null ? listGateways().find(g => g.id === id) : undefined;
  if (!gateway || id === null) return NextResponse.json({ error: 'not found' }, { status: 404 });
  return NextResponse.json({ gateway, status: getStatus(id) });
}

// Update name / key / site / machine. An empty apiKey or site string clears it.
export async function PATCH(req: NextRequest, { params }: { params: { id: string } }) {
  const id = parseId(params.id);
  if (id === null) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 });
  let body: { name?: unknown; apiKey?: unknown; site?: unknown; machineId?: unknown };
  try { body = await req.json(); }
  catch { return NextResponse.json({ ok: false, error: 'invalid JSON body' }, { status: 400 }); }
  const db = getDb();
  if (!db.prepare('SELECT 1 FROM litellm_gateways WHERE id = ?').get(id)) {
    return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 });
  }
  const sets: string[] = []; const vals: unknown[] = [];
  if (typeof body.name === 'string' && body.name.trim()) { sets.push('name = ?'); vals.push(body.name.trim().slice(0, 64)); }
  if (typeof body.apiKey === 'string') { sets.push('api_key = ?'); vals.push(body.apiKey.trim() || null); }
  const site = parseSiteInput(body.site);
  if (!site.ok) {
    return NextResponse.json({ ok: false, error: 'site must be 1-32 letters, digits, spaces, dots, dashes or underscores' }, { status: 400 });
  }
  if (site.site !== undefined) { sets.push('site = ?'); vals.push(site.site); }
  if (body.machineId === null) { sets.push('machine_id = NULL'); }
  else if (typeof body.machineId === 'string' && body.machineId.trim()) {
    if (!db.prepare('SELECT 1 FROM machines WHERE id = ?').get(body.machineId.trim())) {
      return NextResponse.json({ ok: false, error: 'unknown machineId' }, { status: 400 });
    }
    sets.push('machine_id = ?'); vals.push(body.machineId.trim());
  }
  if (sets.length === 0) return NextResponse.json({ ok: false, error: 'nothing to update' }, { status: 400 });
  db.prepare(`UPDATE litellm_gateways SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  const status = await refreshGateway(id);
  return NextResponse.json({ ok: true, gateway: listGateways().find(g => g.id === id), status });
}

export async function DELETE(_req: NextRequest, { params }: { params: { id: string } }) {
  const id = parseId(params.id);
  if (id === null) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 });
  const db = getDb();
  const row = db.prepare('SELECT base_url, name FROM litellm_gateways WHERE id = ?').get(id) as { base_url: string; name: string } | undefined;
  if (!row) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 });
  db.prepare('DELETE FROM litellm_gateways WHERE id = ?').run(id);
  clearStatus(id);
  logEvent({ kind: 'litellm_gateway_removed', target: row.base_url, ok: true, payload: { name: row.name } });
  return NextResponse.json({ ok: true });
}
