import { NextRequest, NextResponse } from 'next/server';
import { IncidentRunSchema } from '@fleetlight/shared';
import { getDb } from '@/lib/db';
import { agentRequestWithFallback } from '@/lib/agents';
import { getRun, upsertIncidentRuns } from '@/lib/incidents/store';
import { notifyFixFinished } from '@/lib/incidents/notify';

export const dynamic = 'force-dynamic';

// Live from the agent while it answers (the dialog polls this every 2 s),
// otherwise the last stored copy.
export async function GET(_req: NextRequest, { params }: { params: { machineId: string; runId: string } }) {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(params.runId)) return NextResponse.json({ error: 'bad run id' }, { status: 400 });
  const db = getDb();
  const r = await agentRequestWithFallback(params.machineId, `/api/incidents/runs/${params.runId}`, { method: 'GET', timeoutMs: 5_000 });
  const parsed = r.ok ? IncidentRunSchema.safeParse(r.data) : null;
  if (parsed?.success) {
    try {
      for (const finished of upsertIncidentRuns(db, params.machineId, [parsed.data])) notifyFixFinished(db, params.machineId, finished);
    } catch (err) {
      console.error('[api/incidents/runs]', err);
    }
    return NextResponse.json(parsed.data);
  }
  const stored = getRun(db, params.runId);
  return stored ? NextResponse.json(stored) : NextResponse.json({ error: 'run not found' }, { status: 404 });
}
