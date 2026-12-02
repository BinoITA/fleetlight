import { NextRequest, NextResponse } from 'next/server';
import { agentFetch, getAgentBaseUrl } from '@/lib/agents';
import { clampTail } from '@/lib/logTail';

export async function GET(
  req: NextRequest,
  { params }: { params: { id: string; name: string } },
) {
  if (!getAgentBaseUrl(params.id)) return NextResponse.json({ error: 'Machine not found' }, { status: 404 });

  const tail = clampTail(req.nextUrl.searchParams.get('tail'));
  const follow = req.nextUrl.searchParams.get('follow') === 'true';

  const path = `/api/services/${encodeURIComponent(params.name)}/logs?tail=${tail}&follow=${follow}`;

  if (follow) {
    try {
      const agentRes = await agentFetch(params.id, path, { signal: req.signal });
      if (!agentRes.ok || !agentRes.body) {
        return NextResponse.json({ error: `Agent returned ${agentRes.status}` }, { status: 502 });
      }
      return new Response(agentRes.body, {
        headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' },
      });
    } catch {
      return NextResponse.json({ error: 'Agent unreachable' }, { status: 502 });
    }
  }

  try {
    const agentRes = await agentFetch(params.id, path);
    if (!agentRes.ok) return NextResponse.json({ error: 'Agent error' }, { status: 502 });
    const data = await agentRes.json();
    return NextResponse.json(data);
  } catch {
    return NextResponse.json({ error: 'Agent unreachable' }, { status: 502 });
  }
}
