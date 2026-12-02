import { NextRequest, NextResponse } from 'next/server';
import { getAgentEndpoint } from '@/lib/agents';
import net from 'net';

export const dynamic = 'force-dynamic';

const TIMEOUT_MS = 1500;

// TCP-probe a port on a registered machine. Returns { ok, ms, error? }.
// Used by the Ports tab to show "is this thing actually answering?" indicators.
export async function GET(
  req: NextRequest,
  { params }: { params: { id: string } },
) {
  const portStr = req.nextUrl.searchParams.get('port');
  const port = portStr ? parseInt(portStr, 10) : NaN;
  if (!port || port < 1 || port > 65535) {
    return NextResponse.json({ ok: false, error: 'invalid port' }, { status: 400 });
  }

  const ep = getAgentEndpoint(params.id);
  if (!ep) return NextResponse.json({ ok: false, error: 'machine not found' }, { status: 404 });

  const start = Date.now();
  const result = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
    const socket = new net.Socket();
    let done = false;
    const finish = (ok: boolean, error?: string) => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch { /* */ }
      resolve({ ok, error });
    };
    socket.setTimeout(TIMEOUT_MS);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false, 'timeout'));
    socket.once('error', err => finish(false, (err as Error).message));
    socket.connect(port, ep.ip);
  });

  return NextResponse.json({ ok: result.ok, ms: Date.now() - start, error: result.error });
}
