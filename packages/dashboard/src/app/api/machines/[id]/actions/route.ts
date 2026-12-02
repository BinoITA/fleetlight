import { NextRequest, NextResponse } from 'next/server';
import { proxyPost } from '@/lib/agents';
import { logEvent } from '@/lib/db';

export async function POST(
  req: NextRequest,
  { params }: { params: { id: string } },
) {
  const body = await req.json();
  // Strip password before logging — never persisted.
  const { password: _pw, ...logSafe } = body || {};
  // Covers the agent's 60 s per-action timeout (start/stop/restart only).
  const result = await proxyPost(params.id, '/api/actions', body, 90_000);

  const eventKind = `${logSafe.kind || 'action'}.${logSafe.action || 'unknown'}`;
  logEvent({
    kind: eventKind,
    target: logSafe.target,
    machineId: params.id,
    ok: result.ok && (result.data as { ok?: boolean })?.ok !== false,
    payload: logSafe,
  });

  if (!result.ok) {
    return NextResponse.json(
      {
        ok: false,
        error: 'error' in result ? result.error : 'Agent error',
        durationMs: 0,
      },
      { status: result.status },
    );
  }

  return NextResponse.json(result.data);
}
