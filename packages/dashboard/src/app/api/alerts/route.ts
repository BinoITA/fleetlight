import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { readActiveAlerts } from '@/lib/alerts/evaluator';
import { webhookHint } from '@/lib/alerts/webhookConfig';
import type { AlertRule, AlertsSnapshot, PublicAlertConfig } from '@/lib/alerts/types';

export const dynamic = 'force-dynamic';

interface RuleRow {
  id: number;
  kind: string;
  threshold: number | null;
  comparison: string | null;
  sustained_seconds: number;
  enabled: number;
  updated_at: string;
}

interface ConfigRow {
  webhook_url: string | null;
  webhook_resolve_enabled: number;
  panel_show_resolved_seconds: number;
  dashboard_public_url: string | null;
}

export async function GET() {
  try {
    const db = getDb();
    const ruleRows = db.prepare(
      'SELECT id, kind, threshold, comparison, sustained_seconds, enabled, updated_at FROM alert_rules ORDER BY id',
    ).all() as RuleRow[];
    const rules: AlertRule[] = ruleRows.map(r => ({
      id: r.id,
      kind: r.kind as AlertRule['kind'],
      threshold: r.threshold,
      comparison: r.comparison as AlertRule['comparison'],
      sustainedSeconds: r.sustained_seconds,
      enabled: r.enabled === 1,
      updatedAt: r.updated_at,
    }));

    const cfgRow = db.prepare(
      'SELECT webhook_url, webhook_resolve_enabled, panel_show_resolved_seconds, dashboard_public_url FROM alert_config WHERE id = 1',
    ).get() as ConfigRow | undefined;
    // Never return the webhook URL itself: it is a bearer secret.
    const config: PublicAlertConfig = {
      hasWebhook: !!cfgRow?.webhook_url,
      webhookHint: webhookHint(cfgRow?.webhook_url),
      webhookResolveEnabled: (cfgRow?.webhook_resolve_enabled ?? 1) === 1,
      panelShowResolvedSeconds: cfgRow?.panel_show_resolved_seconds ?? 0,
      dashboardPublicUrl: cfgRow?.dashboard_public_url ?? null,
    };

    const snapshot: AlertsSnapshot = {
      active: readActiveAlerts(db),
      rules,
      config,
    };
    return NextResponse.json(snapshot);
  } catch (err) {
    console.error('[api/alerts]', err);
    return NextResponse.json({ error: 'Failed to load alerts' }, { status: 500 });
  }
}
