import type { RequestHandler } from 'express';

// Reverse-proxy an OpenAI-compatible request to a specific local inference port.
// Used by the dashboard's /v1/* gateway so that backends bound only to 127.0.0.1
// (most notably ollama on macOS, which defaults to localhost) remain reachable
// from outside the host. The agent listens on 0.0.0.0:3001 and forwards.
//
// URL shape: /v1/proxy/{port}/{...path}  →  http://127.0.0.1:{port}/v1/{...path}
// Example:   /v1/proxy/8081/chat/completions → http://127.0.0.1:8081/v1/chat/completions
//
// Streams the response back unmodified, so SSE chat completions pass through
// chunk-for-chunk. 5-minute timeout to cover long generations.
//
// Routes: app.all(PROXY_ROUTE, createProxyHandler({ listInstances })).

export const PROXY_ROUTE = /^\/v1\/proxy\/(\d+)\/(.*)$/;

const PROXY_TIMEOUT_MS = 5 * 60_000;
const PROXY_ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

export interface ProxyDeps {
  /** The model servers the agent currently detects (detectModelInstances, cached ~4 s). */
  listInstances: () => Promise<Array<{ port: number }>>;
  fetch?: typeof fetch;
}

export function createProxyHandler(deps: ProxyDeps): RequestHandler {
  const doFetch = deps.fetch ?? fetch;
  return async (req, res) => {
    const port = parseInt(req.params[0], 10);
    const subpath = req.params[1] || '';
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      res.status(400).json({ error: { message: 'invalid port', type: 'invalid_request' } });
      return;
    }
    if (!PROXY_ALLOWED_METHODS.has(req.method)) {
      res.status(405).json({ error: { message: `method ${req.method} not allowed`, type: 'invalid_request' } });
      return;
    }
    // Only ports the agent currently detects as model servers. Without this the
    // proxy reached any loopback HTTP service with a /v1 API (admin consoles,
    // internal tools), which defeats binding those services to 127.0.0.1.
    let instances: Array<{ port: number }>;
    try {
      instances = await deps.listInstances();
    } catch {
      instances = [];
    }
    if (!instances.some(i => i.port === port)) {
      res.status(403).json({ error: { message: `port ${port} is not a detected model server`, type: 'invalid_request' } });
      return;
    }
    // Build the target with the URL parser, then check where it really lands.
    // Express has already decoded the captured path once, so "..%2F" arrives
    // as "../", and the parser resolves "..", "%2e%2e" and "\" segments. A
    // path that leaves /v1 (Ollama's /api/delete and /api/pull sit next door)
    // is refused, and so is any encoded slash, backslash or dot left over for
    // the model server to decode later.
    const target = new URL(`/v1/${subpath}`, `http://127.0.0.1:${port}`);
    if (!target.pathname.startsWith('/v1/') || /%(2e|2f|5c)/i.test(target.pathname)) {
      res.status(400).json({ error: { message: 'the proxied path must stay under /v1/', type: 'invalid_request' } });
      return;
    }
    const upstreamUrl = target.href;

    // req.body was already parsed by express.json() (25 MB limit on this route,
    // for vision payloads). For chat completions this is always JSON, so
    // re-serialize and forward.
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && req.body !== undefined;
    const upstreamHeaders: Record<string, string> = {};
    if (hasBody) upstreamHeaders['Content-Type'] = 'application/json';
    // Forward Authorization unchanged, so a backend's own auth keeps working.
    // Nothing else is forwarded: the X-Agent-Token never reaches a model server.
    const incomingAuth = req.headers['authorization'];
    if (typeof incomingAuth === 'string') upstreamHeaders['Authorization'] = incomingAuth;

    // Abort the upstream fetch the moment the client goes away. Before this,
    // disconnects were only wired up after headers arrived — but non-streaming
    // completions don't send headers until generation finishes, so an early
    // disconnect left the backend generating at full GPU for a caller that had
    // already hung up.
    //
    // Listen on `res`, NOT `req`: once express.json() has consumed a request
    // body, the IncomingMessage emits 'close' immediately on message completion
    // — with the socket still wide open. A req listener therefore aborted every
    // proxied POST before the upstream even answered (every gateway completion
    // hung; GETs escaped because their empty body stream is never read).
    // res 'close' fires on actual connection teardown (or after res.end(),
    // where writableEnded guards the abort).
    const clientAbort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) clientAbort.abort();
    });

    let upstream: Response | undefined;
    try {
      upstream = await doFetch(upstreamUrl, {
        method: req.method,
        headers: upstreamHeaders,
        body: hasBody ? JSON.stringify(req.body) : undefined,
        // A redirect from the model server must not take the request off /v1.
        redirect: 'manual',
        signal: AbortSignal.any([clientAbort.signal, AbortSignal.timeout(PROXY_TIMEOUT_MS)]),
      });
    } catch (err) {
      if (clientAbort.signal.aborted) return; // client already gone — no one to answer
      const cause = (err as Error & { cause?: { message?: string } }).cause?.message ?? '';
      res.status(502).json({
        error: {
          message: `upstream :${port} unreachable: ${(err as Error).message}${cause ? ` (${cause})` : ''}`,
          type: 'upstream_error',
        },
      });
      return;
    }

    // Propagate status + relevant headers. Don't blindly forward every header —
    // node-fetch strips hop-by-hop already, but content-encoding can confuse
    // downstream proxies if we re-emit it without the body being re-encoded.
    res.status(upstream.status);
    const contentType = upstream.headers.get('content-type');
    if (contentType) res.setHeader('Content-Type', contentType);
    const cacheControl = upstream.headers.get('cache-control');
    if (cacheControl) res.setHeader('Cache-Control', cacheControl);

    if (!upstream.body) {
      res.end();
      return;
    }

    // Stream the response body back. Use Node's Readable.fromWeb to bridge
    // Web ReadableStream → Node stream → express response. On client disconnect,
    // cancel the upstream so we don't leak the upstream socket.
    const { Readable } = await import('stream');
    const nodeStream = Readable.fromWeb(upstream.body as unknown as import('stream/web').ReadableStream);
    // res, not req — same consumed-body 'close' hazard as the abort wiring above.
    res.on('close', () => {
      if (!res.writableEnded) {
        try { nodeStream.destroy(); } catch { /* */ }
        try { upstream?.body?.cancel(); } catch { /* */ }
      }
    });
    nodeStream.on('error', err => {
      // Upstream blew up mid-stream. Best we can do is end the response;
      // SSE consumers will see the stream close. A client-triggered abort is
      // expected teardown, not worth a warning.
      if (!clientAbort.signal.aborted) {
        console.warn(`[/v1/proxy/${port}] upstream stream error: ${err.message}`);
      }
      if (!res.writableEnded) res.end();
    });
    nodeStream.pipe(res);
  };
}
