import { NextRequest, NextResponse } from 'next/server';
import { getDb, logEvent } from '@/lib/db';
import {
  findInstanceForModel,
  findInstanceAt,
  preferredAgentHost,
  resolveModelAlias,
  type InstanceRow,
} from '@/lib/modelRouter';
import { isEmbeddingModel } from '@/lib/modelKind';
import { agentFetch } from '@/lib/agents';
import { getBrand } from '@/lib/brand';

// Benchmark runner: fires a fixed prompt at a serving endpoint (streamed),
// measures time-to-first-token and decode tokens/sec, and stores the result
// so /analytics can compare the same model across machines, backends, and
// time. Rows are kept indefinitely — that comparison is the whole point.

export const dynamic = 'force-dynamic';

// Big models can take a minute+ just to first token when the KV cache is cold.
const BENCH_TIMEOUT_MS = 180_000;
const BENCH_MAX_TOKENS = 256;
// Identical prompt on every run — cross-run numbers are only comparable when
// prompt length and content are held constant. Don't edit casually: changing
// it invalidates comparisons against every historical row.
const BENCH_PROMPT =
  'Explain how the water cycle works, covering evaporation, condensation, precipitation, and collection. Be thorough and structured.';

interface BenchRow {
  id: number;
  ts: string;
  model: string;
  machine_id: string | null;
  machine_name: string | null;
  backend: string | null;
  port: number | null;
  ok: number;
  ttft_ms: number | null;
  tokens_out: number | null;
  duration_ms: number | null;
  tok_per_s: number | null;
  error: string | null;
}

export async function GET(req: NextRequest) {
  const limit = Math.min(500, Math.max(1, parseInt(req.nextUrl.searchParams.get('limit') ?? '200', 10) || 200));
  const rows = getDb().prepare(`
    SELECT b.*, ma.name AS machine_name
    FROM benchmarks b
    LEFT JOIN machines ma ON ma.id = b.machine_id
    ORDER BY datetime(b.ts) DESC
    LIMIT ?
  `).all(limit) as BenchRow[];
  return NextResponse.json(rows.map(r => ({
    id: r.id,
    ts: r.ts,
    model: r.model,
    machineId: r.machine_id ?? undefined,
    machineName: r.machine_name ?? undefined,
    backend: r.backend ?? undefined,
    port: r.port ?? undefined,
    ok: r.ok === 1,
    ttftMs: r.ttft_ms ?? undefined,
    tokensOut: r.tokens_out ?? undefined,
    durationMs: r.duration_ms ?? undefined,
    tokPerS: r.tok_per_s ?? undefined,
    error: r.error ?? undefined,
  })));
}

function saveRun(row: {
  model: string;
  instance: InstanceRow | null;
  ok: boolean;
  ttftMs?: number;
  tokensOut?: number;
  durationMs?: number;
  tokPerS?: number;
  error?: string;
}): void {
  try {
    getDb().prepare(`
      INSERT INTO benchmarks (ts, model, machine_id, backend, port, ok, ttft_ms, tokens_out, duration_ms, tok_per_s, error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      new Date().toISOString(),
      row.model,
      row.instance?.machineId ?? null,
      row.instance?.backend ?? null,
      row.instance?.port ?? null,
      row.ok ? 1 : 0,
      row.ttftMs ?? null,
      row.tokensOut ?? null,
      row.durationMs ?? null,
      row.tokPerS ?? null,
      row.error ?? null,
    );
    logEvent({
      kind: 'benchmark.run',
      target: row.model,
      machineId: row.instance?.machineId,
      ok: row.ok,
      payload: { tokPerS: row.tokPerS, ttftMs: row.ttftMs, error: row.error },
    });
  } catch (err) {
    console.error('[benchmarks] failed to save run:', err);
  }
}

// POST { model, machineId?, port? } — run one benchmark synchronously and
// return the measurements. machineId+port pin a specific endpoint (Bench
// button on a serving row); otherwise the router picks like a gateway call.
export async function POST(req: NextRequest) {
  let body: { model?: unknown; machineId?: unknown; port?: unknown };
  try { body = await req.json(); }
  catch { return NextResponse.json({ ok: false, error: 'invalid JSON body' }, { status: 400 }); }

  const requestedModel = typeof body.model === 'string' ? body.model : '';
  if (!requestedModel) {
    return NextResponse.json({ ok: false, error: 'model is required' }, { status: 400 });
  }
  const model = resolveModelAlias(requestedModel);

  // The runner measures chat generation; firing the chat prompt at an
  // embedding model just produces a confusing upstream error.
  if (isEmbeddingModel(model)) {
    return NextResponse.json(
      { ok: false, error: `"${requestedModel}" is an embedding model — the benchmark runner measures chat generation. Use /v1/embeddings (or the ${getBrand().mcpName}.embeddings MCP tool) to exercise it.` },
      { status: 400 },
    );
  }

  const machineId = typeof body.machineId === 'string' ? body.machineId : undefined;
  const port = typeof body.port === 'number' ? body.port : undefined;
  const instance = machineId !== undefined && port !== undefined
    ? findInstanceAt(machineId, port)
    : findInstanceForModel(model);
  if (!instance) {
    return NextResponse.json({ ok: false, error: `No live endpoint found for "${requestedModel}"` }, { status: 404 });
  }

  const t0 = Date.now();
  let upstream: Response;
  try {
    upstream = await agentFetch(instance.machineId, `/v1/proxy/${instance.port}/chat/completions`, {
      base: `http://${preferredAgentHost(instance)}:${instance.agentPort}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: BENCH_PROMPT }],
        max_tokens: BENCH_MAX_TOKENS,
        temperature: 0,
        stream: true,
        // Backends that support it (vllm, recent llama.cpp/ollama) send exact
        // completion_tokens in a final usage chunk; others fall back to the
        // chunk count below (llama.cpp-family streams one token per chunk).
        stream_options: { include_usage: true },
      }),
      signal: AbortSignal.timeout(BENCH_TIMEOUT_MS),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    saveRun({ model, instance, ok: false, durationMs: Date.now() - t0, error: `unreachable: ${msg.slice(0, 120)}` });
    return NextResponse.json({ ok: false, error: `failed to reach ${instance.machineName}: ${msg}` }, { status: 502 });
  }

  if (!upstream.ok || !upstream.body) {
    const detail = (await upstream.text().catch(() => '')).slice(0, 200);
    saveRun({ model, instance, ok: false, durationMs: Date.now() - t0, error: `upstream_${upstream.status}: ${detail}` });
    return NextResponse.json(
      { ok: false, error: `backend returned ${upstream.status}: ${detail}` },
      { status: 502 },
    );
  }

  // Walk the SSE stream: TTFT = first chunk carrying delta content; token
  // count = usage.completion_tokens when present, else content-chunk count.
  let firstTokenAt: number | null = null;
  let chunkTokens = 0;
  let usageTokens: number | null = null;
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      // SSE events are newline-delimited; keep the trailing partial line in buf.
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let parsed: { choices?: Array<{ delta?: { content?: string } }>; usage?: { completion_tokens?: number } };
        try { parsed = JSON.parse(payload); } catch { continue; }
        if (typeof parsed.usage?.completion_tokens === 'number') usageTokens = parsed.usage.completion_tokens;
        const content = parsed.choices?.[0]?.delta?.content;
        if (typeof content === 'string' && content.length > 0) {
          if (firstTokenAt === null) firstTokenAt = Date.now();
          chunkTokens++;
        }
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    saveRun({ model, instance, ok: false, durationMs: Date.now() - t0, error: `stream_error: ${msg.slice(0, 120)}` });
    return NextResponse.json({ ok: false, error: `stream failed: ${msg}` }, { status: 502 });
  }

  const durationMs = Date.now() - t0;
  if (firstTokenAt === null) {
    saveRun({ model, instance, ok: false, durationMs, error: 'no_tokens' });
    return NextResponse.json({ ok: false, error: 'stream completed without any content tokens' }, { status: 502 });
  }

  const tokensOut = usageTokens ?? chunkTokens;
  const ttftMs = firstTokenAt - t0;
  const genMs = durationMs - ttftMs;
  // Decode-phase rate: tokens after the first, over the time after the first.
  // A single-token completion has no decode phase to measure.
  const tokPerS = genMs > 0 && tokensOut > 1
    ? Math.round(((tokensOut - 1) / (genMs / 1000)) * 10) / 10
    : null;

  saveRun({ model, instance, ok: true, ttftMs, tokensOut, durationMs, tokPerS: tokPerS ?? undefined });
  return NextResponse.json({
    ok: true,
    model,
    machineId: instance.machineId,
    machineName: instance.machineName,
    backend: instance.backend,
    port: instance.port,
    ttftMs,
    tokensOut,
    durationMs,
    tokPerS,
    tokenCountSource: usageTokens !== null ? 'usage' : 'chunk_estimate',
  });
}
