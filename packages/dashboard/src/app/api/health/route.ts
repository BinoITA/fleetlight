import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { APP_VERSION } from '@/lib/version';

// The dashboard's own health check, open to anyone (monitors, the installer).
// It says only whether the process and its database are up, and the version.
// Machine counts and uptime are at /api/health/details, behind the session.
// 200 = up; 503 = the database does not answer.
export const dynamic = 'force-dynamic';

export async function GET() {
  let dbOk = false;
  try {
    getDb().prepare('SELECT 1').get();
    dbOk = true;
  } catch { /* dbOk stays false */ }
  return NextResponse.json({ status: dbOk ? 'ok' : 'degraded', version: APP_VERSION }, { status: dbOk ? 200 : 503 });
}
