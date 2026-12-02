import { findInstanceForModel, preferredAgentHost, resolveModelAlias, type InstanceRow } from '@/lib/modelRouter';
import { getDb } from '@/lib/db';
import { agentFetch } from '@/lib/agents';

// The OpenAI-compatible gateway behind /v1/chat/completions and
// /v1/embeddings, as plain functions. The routes call them with the request
// body, and the MCP server (app/api/mcp/route.ts) calls them in-process: no
// loopback HTTP, so no Host-header SSRF and no API key to pass around.
//
// Internal apps POST an OpenAI-shape body; we look up which fleet host serves
// that model and reverse-proxy through the agent (agentFetch, so the call
// carries that machine's X-Agent-Token). Streamed and non-streamed responses
// both pass through byte-for-byte: no token counting, no body persistence.
// The middleware requires the API key or a session before a request gets here.

/** Pass this as the body when the request body was not valid JSON. */
export const INVALID_JSON = Symbol('invalid-json');

// ---- chat completions ----

const CHAT_TIMEOUT_MS = 5 * 60_000; // long completions can take minutes

function openAIError(status: number, type: string, message: string) {
  return Response.json(
    { error: { message, type, code: status } },
    { status },
  );
}

// Best-effort logging — wrapped in try/catch so a DB hiccup never breaks the
// response. Written once per request when we know the final shape. Powers the
// API Gateway section of /analytics; 7-day retention enforced by the periodic
// cleanup in lib/db.ts.
interface LogRow {
  model: string;
  instance: InstanceRow | null;
  streaming: boolean;
  status: number;
  ttfbMs: number | null;
  durationMs: number;
  bytesOut: number | null;
  error: string | null;
}
function logGatewayRequest(row: LogRow): void {
  try {
    const db = getDb();
    db.prepare(`
      INSERT INTO gateway_requests
        (ts, model, machine_id, backend, port, streaming, status, ttfb_ms, duration_ms, bytes_out, error, kind)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'chat')
    `).run(
      new Date().toISOString(),
      row.model,
      row.instance?.machineId ?? null,
      row.instance?.backend ?? null,
      row.instance?.port ?? null,
      row.streaming ? 1 : 0,
      row.status,
      row.ttfbMs,
      row.durationMs,
      row.bytesOut,
      row.error,
    );
  } catch (err) {
    // Telemetry must never affect the user-facing response.
    console.error('[gateway] failed to log request:', err);
  }
}

export async function chatCompletion(
  rawBody: unknown,
  opts: { t0?: number; clientSignal?: AbortSignal; timeoutMs?: number } = {},
): Promise<Response> {
  const t0 = opts.t0 ?? Date.now();
  if (rawBody === INVALID_JSON || !rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    logGatewayRequest({
      model: '(invalid-json)',
      instance: null, streaming: false,
      status: 400, ttfbMs: null, durationMs: Date.now() - t0,
      bytesOut: null, error: 'invalid_json',
    });
    return openAIError(400, 'invalid_request', 'request body is not valid JSON');
  }
  const body = rawBody as { model?: string; stream?: boolean; [k: string]: unknown };
  if (!body.model || typeof body.model !== 'string') {
    logGatewayRequest({
      model: '(missing)', instance: null, streaming: false,
      status: 400, ttfbMs: null, durationMs: Date.now() - t0,
      bytesOut: null, error: 'missing_model_field',
    });
    return openAIError(400, 'invalid_request', 'missing required "model" field');
  }
  const streaming = body.stream === true;

  // Alias indirection: "default-chat" → whatever concrete model the operator
  // pointed it at. The upstream backend must see the concrete name (ollama,
  // vllm etc. match on it), so rewrite body.model before proxying — but log
  // the name the caller used, so analytics shows alias traffic as alias traffic.
  const requestedModel = body.model;
  const resolvedModel = resolveModelAlias(requestedModel);
  if (resolvedModel !== requestedModel) body.model = resolvedModel;

  const instance = findInstanceForModel(resolvedModel);
  if (!instance) {
    logGatewayRequest({
      model: requestedModel, instance: null, streaming,
      status: 404, ttfbMs: null, durationMs: Date.now() - t0,
      bytesOut: null, error: 'model_not_found',
    });
    const aliasHint = resolvedModel !== requestedModel ? ` (alias for "${resolvedModel}")` : '';
    return openAIError(
      404,
      'model_not_found',
      `Model "${requestedModel}"${aliasHint} is not currently served by any fleet host`,
    );
  }

  // Route through the agent's /v1/proxy/:port/* (not direct to the backend)
  // because some backends — notably ollama on macOS — bind to 127.0.0.1 and
  // are not reachable from this host. The agent is always on 0.0.0.0:3001.
  //
  // preferredAgentHost() picks the VPN IP when registered, falling back to
  // LAN — see comment in modelRouter.ts for why (LAN ARP cache flakiness).
  //
  // Named so the streaming path below can also observe a mid-stream timeout
  // abort (which kills the pipe without ever reaching the meter's flush()).
  const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? CHAT_TIMEOUT_MS);
  let upstream: Response;
  try {
    upstream = await agentFetch(instance.machineId, `/v1/proxy/${instance.port}/chat/completions`, {
      base: `http://${preferredAgentHost(instance)}:${instance.agentPort}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: timeoutSignal,
    });
  } catch (err) {
    const e = err as Error & { cause?: { message?: string } };
    logGatewayRequest({
      model: requestedModel, instance, streaming,
      status: 502, ttfbMs: null, durationMs: Date.now() - t0,
      bytesOut: null,
      error: `upstream_unreachable: ${e.message.slice(0, 80)}`,
    });
    return openAIError(
      502,
      'upstream_error',
      `failed to reach agent on ${instance.machineName}: ${e.message}${e.cause?.message ? ` (${e.cause.message})` : ''}`,
    );
  }

  // First byte (response headers) is back from upstream. Note: ttfb is the
  // dashboard-side latency to reach the agent + backend's queuing — it does
  // NOT include the time-to-first-token for the model itself, since streaming
  // begins with headers and the agent returns headers immediately.
  const ttfbMs = Date.now() - t0;

  // Pass-through. Response accepts a Web ReadableStream as the body, so
  // streaming SSE works natively. The Content-Type we set covers both
  // streaming (text/event-stream from upstream) and non-streaming (application/json).
  const contentType = upstream.headers.get('content-type') ?? 'application/json';
  const headers: Record<string, string> = { 'Content-Type': contentType };
  // Streaming responses must not be buffered — disable caching so any proxies
  // in between deliver chunks promptly.
  if (contentType.includes('text/event-stream')) {
    headers['Cache-Control'] = 'no-cache, no-transform';
    headers['Connection'] = 'keep-alive';
    // Tell nginx / similar reverse proxies not to buffer SSE.
    headers['X-Accel-Buffering'] = 'no';
  }

  // Wrap the body in a TransformStream so we can count bytes passing through
  // and log a row once the upstream finishes (flush) — works equally for
  // streamed SSE and a single-chunk JSON response. If the upstream body is
  // null (rare for chat-completions but possible on some HEAD-like flows),
  // log immediately with bytes=0.
  if (!upstream.body) {
    logGatewayRequest({
      model: requestedModel, instance, streaming,
      status: upstream.status, ttfbMs, durationMs: Date.now() - t0,
      bytesOut: 0, error: null,
    });
    return new Response(null, { status: upstream.status, headers });
  }

  let bytesOut = 0;
  let logged = false;
  const logOnce = (err: string | null) => {
    if (logged) return;
    logged = true;
    logGatewayRequest({
      model: requestedModel, instance, streaming,
      status: upstream.status, ttfbMs,
      durationMs: Date.now() - t0,
      bytesOut, error: err,
    });
  };

  const meter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytesOut += chunk.byteLength;
      controller.enqueue(chunk);
    },
    flush() {
      // Upstream finished and the stream closes. This is the normal
      // completion path for both streaming and non-streaming. Backend
      // errors still stream a body, so surface the HTTP status in the
      // error column (same convention as the embeddings route).
      logOnce(upstream.status >= 400 ? `upstream_${upstream.status}` : null);
    },
  });

  // If the caller disconnects mid-stream we still want a row in the log.
  // Without this, the flush() above may never fire (upstream keeps producing
  // tokens for a client that's already gone). req.signal aborts when the
  // HTTP connection closes from the client side (clientSignal is req.signal).
  opts.clientSignal?.addEventListener('abort', () => logOnce('client_disconnect'));

  // Same story for the 5-minute upstream timeout: it errors the source stream
  // mid-pipe, so flush() never runs and the request would vanish from the log.
  // logOnce is idempotent, so the timer firing after normal completion is a no-op.
  timeoutSignal.addEventListener('abort', () => logOnce('upstream_timeout'));

  const wrappedBody = upstream.body.pipeThrough(meter);
  return new Response(wrappedBody, { status: upstream.status, headers });
}

// ---- embeddings ----
//
// Same routing strategy as chat completions. Most backends (vllm,
// llama-server, ollama via /api/embeddings) expose this on the same port.

const EMBED_TIMEOUT_MS = 60_000;

interface EmbedLogRow {
  model: string;
  instance: InstanceRow | null;
  status: number;
  durationMs: number;
  bytesOut: number | null;
  error: string | null;
}
function logEmbedRequest(row: EmbedLogRow): void {
  try {
    const db = getDb();
    db.prepare(`
      INSERT INTO gateway_requests
        (ts, model, machine_id, backend, port, streaming, status, ttfb_ms, duration_ms, bytes_out, error, kind)
      VALUES (?, ?, ?, ?, ?, 0, ?, NULL, ?, ?, ?, 'embeddings')
    `).run(
      new Date().toISOString(),
      row.model,
      row.instance?.machineId ?? null,
      row.instance?.backend ?? null,
      row.instance?.port ?? null,
      row.status,
      row.durationMs,
      row.bytesOut,
      row.error,
    );
  } catch (err) {
    console.error('[embeddings] failed to log request:', err);
  }
}

export async function embeddings(
  rawBody: unknown,
  opts: { t0?: number; timeoutMs?: number } = {},
): Promise<Response> {
  const t0 = opts.t0 ?? Date.now();
  if (rawBody === INVALID_JSON || !rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    logEmbedRequest({ model: '(invalid-json)', instance: null, status: 400, durationMs: Date.now() - t0, bytesOut: null, error: 'invalid_json' });
    return openAIError(400, 'invalid_request', 'request body is not valid JSON');
  }
  const body = rawBody as { model?: string; [k: string]: unknown };
  if (!body.model || typeof body.model !== 'string') {
    logEmbedRequest({ model: '(missing)', instance: null, status: 400, durationMs: Date.now() - t0, bytesOut: null, error: 'missing_model_field' });
    return openAIError(400, 'invalid_request', 'missing required "model" field');
  }

  // Same alias indirection as chat/completions: rewrite to the concrete name
  // for the upstream backend, log the caller-supplied name for analytics.
  const requestedModel = body.model;
  const resolvedModel = resolveModelAlias(requestedModel);
  if (resolvedModel !== requestedModel) body.model = resolvedModel;

  const instance = findInstanceForModel(resolvedModel);
  if (!instance) {
    logEmbedRequest({ model: requestedModel, instance: null, status: 404, durationMs: Date.now() - t0, bytesOut: null, error: 'model_not_found' });
    const aliasHint = resolvedModel !== requestedModel ? ` (alias for "${resolvedModel}")` : '';
    return openAIError(
      404,
      'model_not_found',
      `Model "${requestedModel}"${aliasHint} is not currently served by any fleet host`,
    );
  }

  let upstream: Response;
  try {
    upstream = await agentFetch(instance.machineId, `/v1/proxy/${instance.port}/embeddings`, {
      base: `http://${preferredAgentHost(instance)}:${instance.agentPort}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? EMBED_TIMEOUT_MS),
    });
  } catch (err) {
    const e = err as Error & { cause?: { message?: string } };
    logEmbedRequest({ model: requestedModel, instance, status: 502, durationMs: Date.now() - t0, bytesOut: null, error: `upstream_unreachable: ${e.message.slice(0, 80)}` });
    return openAIError(
      502,
      'upstream_error',
      `failed to reach agent on ${instance.machineName}: ${e.message}${e.cause?.message ? ` (${e.cause.message})` : ''}`,
    );
  }

  const buf = await upstream.arrayBuffer();
  logEmbedRequest({
    model: requestedModel, instance,
    status: upstream.status,
    durationMs: Date.now() - t0,
    bytesOut: buf.byteLength,
    error: upstream.ok ? null : `upstream_${upstream.status}`,
  });

  return new Response(buf, {
    status: upstream.status,
    headers: { 'Content-Type': upstream.headers.get('content-type') ?? 'application/json' },
  });
}
