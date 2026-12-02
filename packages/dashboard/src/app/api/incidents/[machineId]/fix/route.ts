import { NextRequest, NextResponse } from 'next/server';
import { IncidentRunSchema } from '@fleetlight/shared';
import { getDb, logEvent } from '@/lib/db';
import { agentRequestWithFallback } from '@/lib/agents';
import { isIncidentOpen, upsertIncidentRuns } from '@/lib/incidents/store';
import { notifyFixStarted } from '@/lib/incidents/notify';

export const dynamic = 'force-dynamic';

// The app router doesn't expose the socket address; without a proxy these
// headers are usually absent, so the run records "dashboard user".
function requester(req: NextRequest): string {
  return req.headers.get('x-forwarded-for')?.split(',')[0].trim() || req.headers.get('x-real-ip') || 'dashboard user';
}

export async function POST(req: NextRequest, { params }: { params: { machineId: string } }) {
  const body = await req.json().catch(() => null) as { incidentKey?: unknown; fixId?: unknown; password?: unknown } | null;
  if (!body || typeof body.incidentKey !== 'string' || typeof body.fixId !== 'string') {
    return NextResponse.json({ error: 'incidentKey and fixId are required' }, { status: 400 });
  }
  if (!isIncidentOpen(getDb(), params.machineId, body.incidentKey)) {
    return NextResponse.json({ error: 'this incident is not open any more (or has not been reported in the last 2 minutes)' }, { status: 409 });
  }
  const requestedBy = requester(req);
  const r = await agentRequestWithFallback(params.machineId, '/api/incidents/fix', {
    method: 'POST',
    timeoutMs: 30_000,
    body: {
      incidentKey: body.incidentKey,
      fixId: body.fixId,
      requestedBy,
      ...(typeof body.password === 'string' && body.password ? { password: body.password } : {}),
    },
  });
  // The password is never logged: only key, fix, requester and outcome.
  const eventPayload = { fixId: body.fixId, requestedBy, status: r.status, via: r.via, error: (r.data as { error?: string } | null)?.error };
  logEvent({ kind: 'incident.fix', machineId: params.machineId, target: body.incidentKey, ok: r.status === 202, payload: eventPayload });
  if (r.status === 202) {
    const parsed = IncidentRunSchema.safeParse((r.data as { run?: unknown } | null)?.run);
    if (parsed.success) {
      try {
        const db = getDb();
        upsertIncidentRuns(db, params.machineId, [parsed.data]);
        notifyFixStarted(db, params.machineId, parsed.data);
      } catch (err) {
        console.error('[api/incidents/fix]', err);
      }
    }
  }
  return NextResponse.json(r.data ?? {}, { status: r.status });
}
