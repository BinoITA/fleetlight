import { NextRequest, NextResponse } from 'next/server';
import { refreshGateway } from '@/lib/litellm/probe';

export const dynamic = 'force-dynamic';

// Immediate probe (the scheduler runs every 60s). Coalesces with an in-flight one.
export async function POST(_req: NextRequest, { params }: { params: { id: string } }) {
  if (!/^\d+$/.test(params.id)) return NextResponse.json({ error: 'not found' }, { status: 404 });
  const status = await refreshGateway(parseInt(params.id, 10));
  if (!status) return NextResponse.json({ error: 'not found' }, { status: 404 });
  return NextResponse.json(status);
}
