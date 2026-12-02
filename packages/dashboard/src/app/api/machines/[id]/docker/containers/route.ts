import { NextRequest, NextResponse } from 'next/server';
import { proxyGet } from '@/lib/agents';

export async function GET(
  _req: NextRequest,
  { params }: { params: { id: string } },
) {
  const result = await proxyGet(params.id, '/api/docker/containers');
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }
  return NextResponse.json(result.data);
}
