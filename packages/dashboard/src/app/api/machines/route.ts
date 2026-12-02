import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { listMachineStatuses } from '@/lib/machineStatus';

// Reads live SQLite state (latest metrics, online status). Without this, Next 14
// may serve a stale cached response in prod build, freezing the Machines panel.
export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    return NextResponse.json(listMachineStatuses(getDb()));
  } catch (err) {
    return NextResponse.json({ error: 'Failed to fetch machines' }, { status: 500 });
  }
}
