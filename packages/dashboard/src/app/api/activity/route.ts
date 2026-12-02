import { NextResponse } from 'next/server';
import { getDb, tsToMs } from '@/lib/db';

// No request-dependent input, so Next 14 prerenders this route STATIC at
// build time and serves that frozen snapshot forever — live DB reads never
// happen (models list stuck at whatever the last deploy's build saw).
// force-dynamic makes every request hit SQLite.
export const dynamic = 'force-dynamic';


export async function GET() {
  try {
    const db = getDb();

    // Recent agent registrations (machines that came online)
    const recentAgents = db.prepare(`
      SELECT
        'agent' as type,
        name || ' connected' as description,
        created_at as timestamp,
        NULL as modelName,
        name as machineName
      FROM machines
      ORDER BY created_at DESC
      LIMIT 3
    `).all() as Record<string, unknown>[];

    // Recent events (service actions, alerts, notes, benchmarks)
    const recentEvents = db.prepare(`
      SELECT
        'event' as type,
        kind || ' · ' || COALESCE(target, '—') as description,
        created_at as timestamp,
        NULL as modelName,
        (SELECT name FROM machines WHERE id = events.machine_id) as machineName,
        ok
      FROM events
      ORDER BY created_at DESC
      LIMIT 10
    `).all() as Record<string, unknown>[];

    // Merge and sort by timestamp. tsToMs normalizes the SQLite "no Z" /
    // app-written "ISO with Z" mismatch — see lib/db.ts.
    const all = [...recentAgents, ...recentEvents]
      .sort((a, b) => tsToMs(typeof b.timestamp === 'string' ? b.timestamp : null) - tsToMs(typeof a.timestamp === 'string' ? a.timestamp : null))
      .slice(0, 12);

    return NextResponse.json(all);
  } catch (err) {
    return NextResponse.json({ error: 'Failed to fetch activity' }, { status: 500 });
  }
}
