import { NextRequest } from 'next/server';
import { embeddings, INVALID_JSON } from '@/lib/gateway';

// Single-URL embeddings gateway. Same routing as /v1/chat/completions; the
// logic lives in lib/gateway.ts. Requires the API key or a session
// (middleware.ts).

export async function POST(req: NextRequest) {
  const t0 = Date.now();
  const body = await req.json().catch(() => INVALID_JSON);
  return embeddings(body, { t0 });
}
