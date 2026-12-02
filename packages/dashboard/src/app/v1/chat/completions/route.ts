import { NextRequest } from 'next/server';
import { chatCompletion, INVALID_JSON } from '@/lib/gateway';

// Single-URL inference gateway: OpenAI-shape chat completions, routed to the
// fleet host that serves the model. The logic lives in lib/gateway.ts so the
// MCP server can call it in-process. Requires the API key or a session
// (middleware.ts).

export async function POST(req: NextRequest) {
  const t0 = Date.now();
  const body = await req.json().catch(() => INVALID_JSON);
  return chatCompletion(body, { t0, clientSignal: req.signal });
}
