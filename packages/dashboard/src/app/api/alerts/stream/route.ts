import { NextRequest } from 'next/server';
import { getDb } from '@/lib/db';
import { subscribe } from '@/lib/alerts/broadcaster';
import { readActiveAlerts } from '@/lib/alerts/evaluator';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const stream = new ReadableStream({
    start(controller) {
      const enc = new TextEncoder();
      let cancelled = false;
      const send = (data: unknown) => {
        if (cancelled) return;
        try { controller.enqueue(enc.encode(`data: ${JSON.stringify(data)}\n\n`)); } catch { /* */ }
      };

      // Initial snapshot so the panel renders immediately.
      send({ active: readActiveAlerts(getDb()) });

      const unsubscribe = subscribe(active => send({ active }));

      const ping = setInterval(() => {
        if (cancelled) return;
        try { controller.enqueue(enc.encode(': keepalive\n\n')); } catch { /* */ }
      }, 25_000);

      const onClose = () => {
        cancelled = true;
        unsubscribe();
        clearInterval(ping);
        try { controller.close(); } catch { /* */ }
      };
      req.signal.addEventListener('abort', onClose);
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
    },
  });
}
