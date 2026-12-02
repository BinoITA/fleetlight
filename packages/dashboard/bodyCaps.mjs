// @ts-check
// Request-body policy for the front server (server.mjs): per-route caps, the
// in-flight budget and the Next version pin, decided from the request head
// alone, before Next reads a byte. Next 14's middleware sandbox
// copies the whole body of every non-GET request into memory before any
// route code runs, so a cap inside a route (lib/readJsonBody.ts, still there
// as the second layer) comes too late to bound memory. Also here: the reaper
// for connections whose client stopped reading (reapStalledWrites).

const MB = 1024 * 1024;

/** Longest-prefix route caps. Everything else gets DEFAULT_BODY_CAP. */
export const BODY_CAPS = Object.freeze([
  // Agent pushes carry the model and disk-scan lists of a host.
  Object.freeze({ prefix: '/api/agents/metrics', maxBytes: 8 * MB }),
  // The OpenAI-compatible gateway: chat requests can carry images.
  Object.freeze({ prefix: '/v1/', maxBytes: 25 * MB }),
]);

export const DEFAULT_BODY_CAP = 1 * MB;

/**
 * All request bodies Next may be holding at once. Each forwarded non-GET
 * request reserves its declared Content-Length until its response closes; a
 * request that would pass the budget gets 503. Per-request caps alone don't
 * bound memory: 12 parallel 25 MB uploads did reach 700 MB of RSS.
 */
export const INFLIGHT_BODY_BUDGET = 64 * MB;

/**
 * A connection whose socket has had unsent response bytes, without any of
 * them moving, for this long is closed: its client stopped reading. SSE
 * responses (text/event-stream) are left alone.
 */
export const STALLED_WRITE_MS = 30_000;

/**
 * The front server reaches into Next 14.2.35 internals (the standalone config
 * hand-off, NextCustomServer); another version needs a fresh look first.
 */
export const REQUIRED_NEXT_VERSION = '14.2.35';

/** @param {string | undefined} version */
export function nextVersionProblem(version) {
  if (version === REQUIRED_NEXT_VERSION) return null;
  return `The front server (server.mjs) is written for Next ${REQUIRED_NEXT_VERSION}, but Next ${version ?? '(not found)'} is installed. ` +
    'Pin next to that version, or check server.mjs and bodyCaps.mjs against the new one and update REQUIRED_NEXT_VERSION.';
}

/**
 * The request path with dot segments resolved and the query dropped, as the
 * router will see it. A protocol-relative "//host/x" stays a path.
 * @param {string} url
 */
function normalizedPath(url) {
  try {
    return new URL(`http://localhost${url.startsWith('/') ? '' : '/'}${url}`).pathname;
  } catch {
    return '';
  }
}

/**
 * The body cap for a request URL. A prefix ending in "/" matches below it;
 * any other prefix matches itself and paths below it, not look-alikes such as
 * "/api/agents/metricsX".
 * @param {string} url
 */
export function bodyCapFor(url) {
  const p = normalizedPath(url);
  let best = null;
  for (const cap of BODY_CAPS) {
    const hit = cap.prefix.endsWith('/')
      ? p.startsWith(cap.prefix)
      : p === cap.prefix || p.startsWith(`${cap.prefix}/`);
    if (hit && (!best || cap.prefix.length > best.prefix.length)) best = cap;
  }
  return best ? best.maxBytes : DEFAULT_BODY_CAP;
}

/**
 * @typedef {{ action: 'allow' } | { action: 'reject', status: 400 | 411 | 413, error: string }} BodyDecision
 */

/**
 * Allow the request, or reject it with 411 (a body of unknown length) or 413
 * (a declared length over the route's cap). GET and HEAD pass: Next does not
 * copy their bodies. A request with neither Content-Length nor
 * Transfer-Encoding has no body (HTTP/1.1 framing), which is how browsers send
 * a DELETE, so it passes too. Node's HTTP parser stops a body at its declared
 * Content-Length, so an allowed request cannot bring more than its cap.
 *
 * @param {{ method?: string, url?: string, headers: Record<string, string | string[] | undefined> }} req
 * @returns {BodyDecision}
 */
export function decideBody(req) {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD') return { action: 'allow' };

  // Transfer-Encoding wins over Content-Length, so with it the length is unknown.
  if (req.headers['transfer-encoding'] !== undefined) {
    return { action: 'reject', status: 411, error: 'Content-Length required' };
  }
  const declared = req.headers['content-length'];
  if (declared === undefined) return { action: 'allow' };
  if (typeof declared !== 'string' || !/^\d+$/.test(declared)) {
    return { action: 'reject', status: 400, error: 'Invalid Content-Length' };
  }
  if (Number(declared) > bodyCapFor(req.url ?? '/')) {
    return { action: 'reject', status: 413, error: 'Request body too large' };
  }
  return { action: 'allow' };
}

/**
 * The body bytes a request will bring: its Content-Length for non-GET/HEAD
 * requests that decideBody allowed, else 0.
 * @param {{ method?: string, headers: Record<string, string | string[] | undefined> }} req
 */
export function declaredLength(req) {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD') return 0;
  const declared = req.headers['content-length'];
  return typeof declared === 'string' && /^\d+$/.test(declared) ? Number(declared) : 0;
}

/**
 * In-flight accounting. tryReserve(n) returns a release function, or null when
 * n more bytes would pass the limit. Release is idempotent, so wiring it to
 * several events (close, error, abort) can never count a request twice or
 * drive the total below zero.
 * @param {number} [limit]
 */
export function createBodyBudget(limit = INFLIGHT_BODY_BUDGET) {
  let inFlight = 0;
  const noop = () => {};
  return {
    get inFlight() { return inFlight; },
    /** @param {number} n */
    tryReserve(n) {
      if (n <= 0) return noop;
      if (inFlight + n > limit) return null;
      inFlight += n;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        inFlight -= n;
      };
    },
  };
}

/**
 * Ties a budget reservation to the request's lifetime: release when the
 * response closes OR when the socket closes, whichever comes first, exactly
 * once. The socket matters under HTTP pipelining: a response queued behind
 * another never gets the socket, so when the connection dies first (the
 * response ahead was a 411/413 that closes it, a reset, a 408) that response
 * never emits 'close', and a reservation tied to it alone would leak forever.
 * Both listeners come off once either fires, so a keep-alive socket serving
 * many requests collects none.
 *
 * @param {{ socket: import('node:events').EventEmitter & { closed?: boolean } }} req
 * @param {import('node:events').EventEmitter} res
 * @param {() => void} release
 */
export function bindRelease(req, res, release) {
  const sock = req.socket;
  if (sock.closed) { release(); return; }
  const done = () => {
    sock.off('close', done);
    res.off('close', done);
    release();
  };
  res.once('close', done);
  sock.once('close', done);
}

/** @typedef {{ action: 'reject', status: 503, error: string, headers: Record<string, string> }} BusyDecision */

/** @type {Readonly<BusyDecision>} */
export const BUSY = Object.freeze({ action: 'reject', status: 503, error: 'Server busy, try again shortly', headers: Object.freeze({ 'Retry-After': '2' }) });

/**
 * The front server's whole decision on a request head: the route cap
 * (decideBody), then the pipelining rule, then the in-flight budget.
 *
 * Pipelining: a request whose response is queued behind another one on the
 * same connection (Node gives that response no socket yet: res.socket is
 * null) gets 503 when it brings a body, without reserving. Its response can
 * only go out after the ones ahead of it, which a client that stops reading
 * holds back forever, and a reservation would be held with it. Browsers,
 * undici (the agent) and other usual clients don't pipeline.
 *
 * A reservation is tied to the request with bindRelease. A request that
 * reserves nothing (GET, no body) gets no listener, so a long pipeline
 * cannot pile listeners up on one socket.
 *
 * @param {{ method?: string, url?: string, headers: Record<string, string | string[] | undefined>, socket: import('node:events').EventEmitter & { closed?: boolean } }} req
 * @param {import('node:events').EventEmitter & { socket: unknown }} res
 * @param {ReturnType<typeof createBodyBudget>} budget
 * @returns {BodyDecision | BusyDecision}
 */
export function admitRequest(req, res, budget) {
  const decision = decideBody(req);
  if (decision.action === 'reject') return decision;
  const bytes = declaredLength(req);
  if (bytes === 0) return decision;
  if (!res.socket) return BUSY;
  const release = budget.tryReserve(bytes);
  if (!release) return BUSY;
  bindRelease(req, res, release);
  return decision;
}

/**
 * Whether a response is an SSE stream, which may legitimately sit unread.
 * Relies on Next setting response headers with res.setHeader (so getHeader
 * sees them); headers passed only to writeHead would be missed.
 * @param {{ getHeader?: (name: string) => unknown } | null} res
 */
function isEventStream(res) {
  const type = res?.getHeader?.('content-type');
  return typeof type === 'string' && type.trimStart().toLowerCase().startsWith('text/event-stream');
}

/**
 * Closes connections whose client stopped reading: unsent response bytes sit
 * in the socket's write buffer and none of them has moved for stallMs. Nothing
 * else would end them: requestTimeout and headersTimeout only cover receiving
 * the request, and server.timeout (idle sockets) would also cut a long model
 * answer that is still being computed. Closing the socket closes the
 * response, which releases its budget share (bindRelease).
 *
 * "Moved" means bytes reached the kernel since the last look: the socket's
 * bytesWritten minus writableLength (what is queued or still being written)
 * went up. A response with nothing unsent, however long it takes, is never
 * touched; nor is an SSE response (text/event-stream), whose client may
 * legitimately sit on it. The check is per completed write, so one large
 * write counts as moving only once it is all out: a client reading a single
 * 1 MB write at under ~30 KB/s could be cut.
 *
 * @param {import('node:http').Server} server
 * @param {{ stallMs?: number, sweepMs?: number, log?: (line: string) => void }} [opts]
 */
export function reapStalledWrites(server, opts = {}) {
  const stallMs = opts.stallMs ?? STALLED_WRITE_MS;
  const sweepMs = opts.sweepMs ?? Math.max(100, Math.floor(stallMs / 6));
  const log = opts.log ?? (line => console.warn(line));
  /** @typedef {{ res: import('node:http').ServerResponse | null, sent: number, since: number }} Watch */
  /** @type {Map<import('node:net').Socket, Watch>} */
  const watched = new Map();

  server.on('connection', socket => {
    watched.set(socket, { res: null, sent: -1, since: Date.now() });
    socket.once('close', () => watched.delete(socket));
  });
  // The response currently writing on each socket, for the SSE exemption. A
  // pipelined response gets its socket later ('socket' event).
  server.on('request', (req, res) => {
    const w = watched.get(req.socket);
    if (!w) return;
    if (res.socket) w.res = res;
    else res.once('socket', () => { w.res = res; });
  });

  const timer = setInterval(() => {
    const now = Date.now();
    for (const [socket, w] of watched) {
      const sent = socket.bytesWritten - socket.writableLength;
      if (socket.writableLength === 0 || sent !== w.sent || isEventStream(w.res)) {
        w.sent = sent;
        w.since = now;
      } else if (now - w.since >= stallMs) {
        watched.delete(socket);
        log(`[server] Closed a connection from ${socket.remoteAddress}: its client stopped reading (${socket.writableLength} bytes unsent for ${Math.round((now - w.since) / 1000)} s).`);
        socket.destroy();
      }
    }
  }, sweepMs);
  timer.unref();
  server.once('close', () => clearInterval(timer));
}

