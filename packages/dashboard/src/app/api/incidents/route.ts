import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { incidentSummary, listIncidents, listRuns, readFixStates } from '@/lib/incidents/store';
import { publicBaseUrl } from '@/lib/incidents/notify';
import type { IncidentsSnapshot } from '@/lib/incidents/types';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const db = getDb();
    if (req.nextUrl.searchParams.get('summary') === '1') return NextResponse.json(incidentSummary(db));
    const snapshot: IncidentsSnapshot = {
      incidents: listIncidents(db),
      runs: listRuns(db, 20),
      fixState: readFixStates(db),
      publicBaseUrl: publicBaseUrl(db),
    };
    return NextResponse.json(snapshot);
  } catch (err) {
    console.error('[api/incidents]', err);
    return NextResponse.json({ error: 'Failed to load incidents' }, { status: 500 });
  }
}
