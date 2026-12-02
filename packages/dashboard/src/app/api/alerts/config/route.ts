import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { parseWebhookUrl, webhookHint } from '@/lib/alerts/webhookConfig';

export const dynamic = 'force-dynamic';

export async function PATCH(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const updates: string[] = [];
  const values: (string | number | null)[] = [];

  if (body.webhookUrl !== undefined) {
    // https only: alert text names machines and incidents, and the URL is a secret.
    const parsed = parseWebhookUrl(body.webhookUrl);
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
    updates.push('webhook_url = ?');
    values.push(parsed.value);
  }
  if (body.webhookResolveEnabled !== undefined) {
    updates.push('webhook_resolve_enabled = ?');
    values.push(body.webhookResolveEnabled ? 1 : 0);
  }
  if (body.panelShowResolvedSeconds !== undefined) {
    const v = Math.max(0, Math.floor(Number(body.panelShowResolvedSeconds)));
    if (!Number.isFinite(v)) return NextResponse.json({ error: 'panelShowResolvedSeconds must be a number' }, { status: 400 });
    updates.push('panel_show_resolved_seconds = ?');
    values.push(v);
  }

  if (body.dashboardPublicUrl !== undefined) {
    const v = typeof body.dashboardPublicUrl === 'string' ? body.dashboardPublicUrl.trim().replace(/\/+$/, '') : '';
    if (v && !/^https?:\/\/[^\s]+$/.test(v)) return NextResponse.json({ error: 'dashboardPublicUrl must be an http(s) URL' }, { status: 400 });
    updates.push('dashboard_public_url = ?');
    values.push(v || null);
  }

  if (updates.length === 0) return NextResponse.json({ error: 'no fields to update' }, { status: 400 });

  try {
    const db = getDb();
    db.prepare(`UPDATE alert_config SET ${updates.join(', ')} WHERE id = 1`).run(...values);
    const row = db.prepare(
      'SELECT webhook_url, webhook_resolve_enabled, panel_show_resolved_seconds, dashboard_public_url FROM alert_config WHERE id = 1',
    ).get() as { webhook_url: string | null; webhook_resolve_enabled: number; panel_show_resolved_seconds: number; dashboard_public_url: string | null } | undefined;
    // Same masked shape as GET /api/alerts: the webhook URL is never echoed back.
    return NextResponse.json({
      hasWebhook: !!row?.webhook_url,
      webhookHint: webhookHint(row?.webhook_url),
      webhookResolveEnabled: (row?.webhook_resolve_enabled ?? 1) === 1,
      panelShowResolvedSeconds: row?.panel_show_resolved_seconds ?? 0,
      dashboardPublicUrl: row?.dashboard_public_url ?? null,
    });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}
