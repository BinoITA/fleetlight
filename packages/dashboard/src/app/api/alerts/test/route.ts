import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { buildPayload, postWebhook } from '@/lib/alerts/webhook';
import type { AlertState } from '@/lib/alerts/types';

export const dynamic = 'force-dynamic';

interface ConfigRow { webhook_url: string | null }

// Fires a synthetic alert through the webhook so the user can verify their URL works.
// Does NOT touch alert_state — pure side-effect.
export async function POST(_req: NextRequest) {
  try {
    const db = getDb();
    const cfg = db.prepare('SELECT webhook_url FROM alert_config WHERE id = 1').get() as ConfigRow | undefined;
    const url = cfg?.webhook_url;
    if (!url) return NextResponse.json({ ok: false, error: 'No webhook URL configured' }, { status: 400 });

    const fakeAlert: AlertState = {
      id: 0,
      ruleId: 0,
      ruleKind: 'cpu',
      machineId: null,
      machineName: 'fleetlight-test',
      context: { value: 99, threshold: 95 },
      firedAt: new Date().toISOString(),
      severity: 'warn',
      message: 'webhook test — your alerts pipeline works ✓',
    };
    await postWebhook(url, buildPayload('fire', fakeAlert));
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json({ ok: false, error: (err as Error).message }, { status: 500 });
  }
}
