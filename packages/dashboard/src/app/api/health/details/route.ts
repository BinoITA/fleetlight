import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { APP_VERSION } from '@/lib/version';

// Operational detail for signed-in users (the middleware requires a session
// on everything under /api except the open /api/health): whether the
// database opens, how many machines reported in the last 2 minutes, and how
// long this process has run.
export const dynamic = 'force-dynamic';

export async function GET() {
  let dbOk = false;
  let machinesOnline = 0;
  try {
    const row = getDb().prepare(
      `SELECT COUNT(*) AS n FROM machines
       WHERE last_heartbeat_at IS NOT NULL
         AND datetime(last_heartbeat_at) > datetime('now', '-2 minutes')`,
    ).get() as { n: number } | undefined;
    machinesOnline = row?.n ?? 0;
    dbOk = true;
  } catch { /* dbOk stays false */ }

  return NextResponse.json({
    status: dbOk ? 'ok' : 'degraded',
    version: APP_VERSION,
    dbOk,
    machinesOnline,
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  }, { status: dbOk ? 200 : 503 });
}
