import { NextRequest, NextResponse } from 'next/server';
import { agentRequestWithFallback } from '@/lib/agents';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest, { params }: { params: { machineId: string } }) {
  const ports = (req.nextUrl.searchParams.get('ports') ?? '').split(',').map(Number)
    .filter(p => Number.isInteger(p) && p > 0 && p < 65536).slice(0, 20);
  if (ports.length === 0) return NextResponse.json([]);
  const r = await agentRequestWithFallback(params.machineId, `/api/incidents/precheck?ports=${ports.join(',')}`, { method: 'GET', timeoutMs: 10_000 });
  return NextResponse.json(r.data ?? [], { status: r.ok ? 200 : r.status });
}
