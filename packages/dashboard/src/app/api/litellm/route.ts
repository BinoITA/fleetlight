import { NextRequest, NextResponse } from 'next/server';
import { getDb, logEvent } from '@/lib/db';
import { listGateways, getAllStatuses, refreshGateway, normalizeBaseUrl, resolveGatewayMachine } from '@/lib/litellm/probe';
import { parseBaseUrl } from '@/lib/litellm/correlate';
import { parseSiteInput } from '@/lib/siteInput';

export const dynamic = 'force-dynamic';

// Gateways (never the key) + the prober's latest status per gateway.
export async function GET() {
  return NextResponse.json({ gateways: listGateways(), statuses: getAllStatuses() });
}

// Register a gateway. Site + machine default from the URL's host when it
// matches a fleet machine (the machine's site tag); both can be given explicitly.
export async function POST(req: NextRequest) {
  let body: { name?: unknown; baseUrl?: unknown; apiKey?: unknown; site?: unknown; machineId?: unknown };
  try { body = await req.json(); }
  catch { return NextResponse.json({ ok: false, error: 'invalid JSON body' }, { status: 400 }); }

  const baseUrl = typeof body.baseUrl === 'string' ? normalizeBaseUrl(body.baseUrl) : '';
  const parsed = baseUrl ? parseBaseUrl(baseUrl) : null;
  if (!parsed || !/^https?:\/\//.test(baseUrl)) {
    return NextResponse.json({ ok: false, error: 'baseUrl must be an http(s) URL, e.g. http://litellm.local:4000' }, { status: 400 });
  }
  const apiKey = typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : null;
  const guess = resolveGatewayMachine(baseUrl);
  const machineId = typeof body.machineId === 'string' && body.machineId.trim() ? body.machineId.trim() : guess?.id ?? null;
  const siteInput = parseSiteInput(body.site);
  if (!siteInput.ok) {
    return NextResponse.json({ ok: false, error: 'site must be 1-32 letters, digits, spaces, dots, dashes or underscores' }, { status: 400 });
  }
  const site = siteInput.site ?? guess?.site ?? '';
  const name = typeof body.name === 'string' && body.name.trim()
    ? body.name.trim().slice(0, 64)
    : `${site ? `${site} ` : ''}LiteLLM (${parsed.host})`;

  const db = getDb();
  if (machineId && !db.prepare('SELECT 1 FROM machines WHERE id = ?').get(machineId)) {
    return NextResponse.json({ ok: false, error: `unknown machineId "${machineId}"` }, { status: 400 });
  }
  if (db.prepare('SELECT 1 FROM litellm_gateways WHERE base_url = ?').get(baseUrl)) {
    return NextResponse.json({ ok: false, error: 'a gateway with this URL is already registered' }, { status: 409 });
  }
  const info = db.prepare(
    'INSERT INTO litellm_gateways (name, base_url, api_key, site, machine_id) VALUES (?, ?, ?, ?, ?)',
  ).run(name, baseUrl, apiKey, site, machineId);
  const id = Number(info.lastInsertRowid);
  logEvent({ kind: 'litellm_gateway_added', target: baseUrl, machineId: machineId ?? undefined, ok: true, payload: { name, site, hasKey: !!apiKey } });
  const status = await refreshGateway(id);
  const gateway = listGateways().find(g => g.id === id);
  return NextResponse.json({ ok: true, gateway, status }, { status: 201 });
}
