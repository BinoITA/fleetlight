import { describe, it, expect, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { readFileSync } from 'fs';
import http from 'http';
import net from 'net';
import path from 'path';
import {
  BODY_CAPS, BUSY, DEFAULT_BODY_CAP, INFLIGHT_BODY_BUDGET, REQUIRED_NEXT_VERSION, STALLED_WRITE_MS,
  admitRequest, bindRelease, bodyCapFor, createBodyBudget, declaredLength, decideBody, nextVersionProblem, reapStalledWrites,
} from '../../../bodyCaps.mjs';

// The front server's decision (server.mjs runs it before Next sees a byte of
// the request): allow, 411 or 413, from the method, path and headers alone.

const MB = 1024 * 1024;
const post = (url: string, headers: Record<string, string>) => decideBody({ method: 'POST', url, headers });

describe('body caps table', () => {
  it('is 8 MB for metrics pushes, 25 MB for the /v1 gateway, 1 MB for everything else', () => {
    expect(DEFAULT_BODY_CAP).toBe(1 * MB);
    expect(BODY_CAPS).toEqual([
      { prefix: '/api/agents/metrics', maxBytes: 8 * MB },
      { prefix: '/v1/', maxBytes: 25 * MB },
    ]);
    expect(bodyCapFor('/api/agents/metrics')).toBe(8 * MB);
    expect(bodyCapFor('/api/agents/metrics?x=1')).toBe(8 * MB);
    expect(bodyCapFor('/api/agents/metrics/')).toBe(8 * MB);
    expect(bodyCapFor('/v1/chat/completions')).toBe(25 * MB);
    expect(bodyCapFor('/api/agents/register')).toBe(1 * MB);
    expect(bodyCapFor('/api/auth/login')).toBe(1 * MB);
    // Look-alikes get the default, not the larger cap.
    expect(bodyCapFor('/api/agents/metricsX')).toBe(1 * MB);
    expect(bodyCapFor('/v1')).toBe(1 * MB);
    expect(bodyCapFor('/V1/chat/completions')).toBe(1 * MB);
    expect(bodyCapFor('/v1/../api/machines')).toBe(1 * MB);
    expect(bodyCapFor('//v1/x')).toBe(1 * MB);
  });
});

describe('decideBody', () => {
  it('lets GET and HEAD through untouched', () => {
    for (const method of ['GET', 'HEAD']) {
      expect(decideBody({ method, url: '/api/machines', headers: { 'content-length': String(256 * MB) } })).toEqual({ action: 'allow' });
      expect(decideBody({ method, url: '/', headers: { 'transfer-encoding': 'chunked' } })).toEqual({ action: 'allow' });
    }
  });

  it('answers 411 to a body without a length (chunked)', () => {
    expect(post('/api/auth/login', { 'transfer-encoding': 'chunked' })).toEqual({ action: 'reject', status: 411, error: 'Content-Length required' });
    expect(post('/api/agents/metrics', { 'transfer-encoding': 'gzip, chunked' })).toMatchObject({ status: 411 });
    // Transfer-Encoding wins over a Content-Length (HTTP/1.1), so no length can be trusted.
    expect(post('/api/auth/login', { 'transfer-encoding': 'chunked', 'content-length': '10' })).toMatchObject({ status: 411 });
  });

  it('answers 413 when Content-Length is over the route cap, and allows up to it', () => {
    expect(post('/api/machines', { 'content-length': String(256 * MB) })).toEqual({ action: 'reject', status: 413, error: 'Request body too large' });
    expect(post('/api/machines', { 'content-length': String(1 * MB) })).toEqual({ action: 'allow' });
    expect(post('/api/machines', { 'content-length': String(1 * MB + 1) })).toMatchObject({ status: 413 });
    expect(post('/api/agents/metrics', { 'content-length': String(8 * MB) })).toEqual({ action: 'allow' });
    expect(post('/api/agents/metrics', { 'content-length': String(8 * MB + 1) })).toMatchObject({ status: 413 });
    expect(post('/v1/chat/completions', { 'content-length': String(25 * MB) })).toEqual({ action: 'allow' });
    expect(post('/v1/chat/completions', { 'content-length': String(25 * MB + 1) })).toMatchObject({ status: 413 });
    for (const method of ['PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      expect(decideBody({ method, url: '/api/alerts/config', headers: { 'content-length': String(2 * MB) } })).toMatchObject({ status: 413 });
    }
  });

  it('allows requests with no body at all (no Content-Length, no Transfer-Encoding), such as a browser DELETE', () => {
    expect(decideBody({ method: 'DELETE', url: '/api/machines/gpu-box-1', headers: {} })).toEqual({ action: 'allow' });
    expect(post('/api/auth/logout', { 'content-length': '0' })).toEqual({ action: 'allow' });
  });

  it('refuses a malformed Content-Length', () => {
    expect(post('/api/auth/login', { 'content-length': 'abc' })).toMatchObject({ action: 'reject', status: 400 });
    expect(post('/api/auth/login', { 'content-length': '-1' })).toMatchObject({ action: 'reject', status: 400 });
  });
});

describe('in-flight body budget', () => {
  it('is 64 MB', () => {
    expect(INFLIGHT_BODY_BUDGET).toBe(64 * MB);
  });

  it('adds declared lengths, refuses what would pass the budget, and releases each reservation once', () => {
    const budget = createBodyBudget(64 * MB);
    const a = budget.tryReserve(25 * MB);
    const b = budget.tryReserve(25 * MB);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(budget.inFlight).toBe(50 * MB);
    expect(budget.tryReserve(25 * MB)).toBeNull(); // 75 > 64
    expect(budget.inFlight).toBe(50 * MB);
    const c = budget.tryReserve(14 * MB); // exactly 64
    expect(c).not.toBeNull();
    expect(budget.tryReserve(1)).toBeNull();

    // Released on close, on error and on abort: whichever fires, once.
    a!(); a!(); a!();
    expect(budget.inFlight).toBe(39 * MB);
    b!(); c!(); c!();
    expect(budget.inFlight).toBe(0);
    expect(budget.tryReserve(25 * MB)).not.toBeNull();
  });

  it('never goes negative, and a request with no body reserves nothing', () => {
    const budget = createBodyBudget(10);
    const none = budget.tryReserve(0);
    expect(none).not.toBeNull();
    none!(); none!();
    expect(budget.inFlight).toBe(0);
    const r = budget.tryReserve(10)!;
    r(); r();
    expect(budget.inFlight).toBe(0);
  });

  it('counts the declared length of non-GET requests only', () => {
    expect(declaredLength({ method: 'POST', headers: { 'content-length': '1048576' } })).toBe(MB);
    expect(declaredLength({ method: 'POST', headers: {} })).toBe(0);
    expect(declaredLength({ method: 'GET', headers: { 'content-length': '1048576' } })).toBe(0);
    expect(declaredLength({ method: 'HEAD', headers: { 'content-length': '5' } })).toBe(0);
  });
});

describe('Next version pin', () => {
  it('the front server runs only on the Next version it was written for', () => {
    expect(REQUIRED_NEXT_VERSION).toBe('14.2.35');
    expect(nextVersionProblem('14.2.35')).toBeNull();
    expect(nextVersionProblem('14.2.36')).toMatch(/14\.2\.35.*14\.2\.36/);
    expect(nextVersionProblem(undefined)).toMatch(/14\.2\.35/);
    const pkg = JSON.parse(readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf8'));
    expect(pkg.dependencies.next).toBe(REQUIRED_NEXT_VERSION);
  });
});

describe('bindRelease', () => {
  // A pipelined response queued behind another never gets the socket, so its
  // 'close' may never fire when the connection dies first: the socket's
  // 'close' must release too, and either event exactly once.
  function pair(socketClosed = false) {
    const socket = Object.assign(new EventEmitter(), { closed: socketClosed });
    const res = new EventEmitter();
    let released = 0;
    bindRelease({ socket }, res, () => { released += 1; });
    return { socket, res, count: () => released };
  }

  it('releases on the response closing, once, and stops listening on the shared socket', () => {
    const p = pair();
    p.res.emit('close');
    expect(p.count()).toBe(1);
    p.socket.emit('close');
    p.res.emit('close');
    expect(p.count()).toBe(1);
    // Keep-alive sockets serve many requests: no listener may be left behind.
    expect(p.socket.listenerCount('close')).toBe(0);
  });

  it('releases on the socket closing when the response never does', () => {
    const p = pair();
    p.socket.emit('close');
    expect(p.count()).toBe(1);
    p.res.emit('close');
    expect(p.count()).toBe(1);
    expect(p.res.listenerCount('close')).toBe(0);
  });

  it('releases at once when the socket is already closed', () => {
    const p = pair(true);
    expect(p.count()).toBe(1);
    p.res.emit('close');
    p.socket.emit('close');
    expect(p.count()).toBe(1);
  });

  it('keeps the budget whole through the pipelining sequence', () => {
    const budget = createBodyBudget(64 * MB);
    const socket = Object.assign(new EventEmitter(), { closed: false });
    const queued = new EventEmitter(); // a response that never gets the socket
    const release = budget.tryReserve(25 * MB)!;
    bindRelease({ socket }, queued, release);
    expect(budget.inFlight).toBe(25 * MB);
    socket.emit('close');
    expect(budget.inFlight).toBe(0);
  });
});

describe('admitRequest (server.mjs runs it on every request head)', () => {
  // A fake request/response pair. `queued` is a response waiting behind
  // another one on the same socket (HTTP pipelining): Node gives it no socket
  // until the responses ahead of it are out.
  function pair(method: string, url: string, headers: Record<string, string>, queued = false) {
    const socket = Object.assign(new EventEmitter(), { closed: false });
    const res = Object.assign(new EventEmitter(), { socket: queued ? null : socket });
    return { req: { method, url, headers, socket }, res, socket };
  }

  it('reserves an active request body until its response closes', () => {
    const budget = createBodyBudget(64 * MB);
    const p = pair('POST', '/v1/chat/completions', { 'content-length': String(25 * MB) });
    expect(admitRequest(p.req, p.res, budget)).toEqual({ action: 'allow' });
    expect(budget.inFlight).toBe(25 * MB);
    expect(p.socket.listenerCount('close')).toBe(1);
    p.res.emit('close');
    expect(budget.inFlight).toBe(0);
    expect(p.socket.listenerCount('close')).toBe(0);
  });

  it('refuses a body queued behind another response with 503, reserving nothing', () => {
    const budget = createBodyBudget(64 * MB);
    const p = pair('POST', '/v1/chat/completions', { 'content-length': String(25 * MB) }, true);
    expect(admitRequest(p.req, p.res, budget)).toEqual(BUSY);
    expect(BUSY).toEqual({ action: 'reject', status: 503, error: 'Server busy, try again shortly', headers: { 'Retry-After': '2' } });
    expect(budget.inFlight).toBe(0);
    expect(p.socket.listenerCount('close')).toBe(0);
    // Even a 2-byte body: a client that pipelines bodies gets them answered 503.
    expect(admitRequest(pair('POST', '/api/auth/login', { 'content-length': '2' }, true).req, pair('POST', '/', {}, true).res, budget)).toEqual(BUSY);
  });

  it('lets queued requests without a body through (pipelined GETs, a body-less DELETE)', () => {
    const budget = createBodyBudget(64 * MB);
    for (const p of [
      pair('GET', '/api/health', {}, true),
      pair('DELETE', '/api/machines/gpu-box-1', {}, true),
      pair('POST', '/api/auth/logout', { 'content-length': '0' }, true),
    ]) {
      expect(admitRequest(p.req, p.res, budget)).toEqual({ action: 'allow' });
    }
    expect(budget.inFlight).toBe(0);
  });

  it('adds no listener for a request that reserves nothing, so pipelining cannot pile them up', () => {
    const budget = createBodyBudget(64 * MB);
    const socket = Object.assign(new EventEmitter(), { closed: false });
    for (let i = 0; i < 30; i++) {
      const res = Object.assign(new EventEmitter(), { socket: i === 0 ? socket : null });
      expect(admitRequest({ method: 'GET', url: '/api/health', headers: {}, socket }, res, budget)).toEqual({ action: 'allow' });
      expect(res.listenerCount('close')).toBe(0);
    }
    expect(socket.listenerCount('close')).toBe(0);
  });

  it('keeps the cap answers (411, 413) first, and answers 503 when the budget is full', () => {
    const budget = createBodyBudget(64 * MB);
    expect(admitRequest(pair('POST', '/api/machines', { 'content-length': String(2 * MB) }, true).req, pair('POST', '/', {}, true).res, budget))
      .toMatchObject({ action: 'reject', status: 413 });
    expect(admitRequest(pair('POST', '/api/machines', { 'transfer-encoding': 'chunked' }).req, pair('POST', '/', {}).res, budget))
      .toMatchObject({ action: 'reject', status: 411 });
    for (let i = 0; i < 2; i++) {
      const a = pair('POST', '/v1/chat/completions', { 'content-length': String(25 * MB) });
      expect(admitRequest(a.req, a.res, budget)).toEqual({ action: 'allow' });
    }
    const b = pair('POST', '/v1/chat/completions', { 'content-length': String(25 * MB) });
    expect(admitRequest(b.req, b.res, budget)).toEqual(BUSY);
    expect(budget.inFlight).toBe(50 * MB);
    expect(b.socket.listenerCount('close')).toBe(0);
  });
});

describe('reapStalledWrites (real sockets)', () => {
  // Short times so the test runs in seconds; production uses STALLED_WRITE_MS.
  const STALL = 600;
  const SWEEP = 100;
  const BIG = Buffer.alloc(32 * MB, 0x61); // more than both socket buffers hold
  let server: http.Server | null = null;
  const clients: net.Socket[] = [];
  afterEach(async () => {
    for (const c of clients.splice(0)) c.destroy();
    if (server) await new Promise(r => { server!.closeAllConnections(); server!.close(r); });
    server = null;
  });

  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

  async function start(handler: http.RequestListener) {
    const lines: string[] = [];
    server = http.createServer(handler);
    reapStalledWrites(server, { stallMs: STALL, sweepMs: SWEEP, log: (l: string) => lines.push(l) });
    await new Promise<void>(r => server!.listen(0, '127.0.0.1', () => r()));
    return { port: (server.address() as net.AddressInfo).port, lines };
  }

  /** Sends a GET and never reads (paused) unless told to. */
  async function client(port: number, p: string) {
    const s = net.connect(port, '127.0.0.1');
    clients.push(s);
    s.on('error', () => { /* destroyed in afterEach */ });
    await new Promise(r => s.once('connect', r));
    s.pause();
    s.write(`GET ${p} HTTP/1.1\r\nHost: x\r\n\r\n`);
    return s;
  }

  /** Reads again; resolves whether the server ended the connection, and how much came. */
  function drain(s: net.Socket, ms = 3000): Promise<{ ended: boolean; bytes: number }> {
    return new Promise(resolve => {
      let bytes = 0;
      const timer = setTimeout(() => resolve({ ended: false, bytes }), ms);
      s.on('data', d => { bytes += d.length; });
      s.on('close', () => { clearTimeout(timer); resolve({ ended: true, bytes }); });
      s.resume();
    });
  }

  it('is 30 s in production', () => {
    expect(STALLED_WRITE_MS).toBe(30_000);
  });

  it('closes a connection whose client stopped reading a response, and the response closes', async () => {
    let resClosed = false;
    const { port, lines } = await start((req, res) => {
      res.on('close', () => { resClosed = true; });
      res.writeHead(200, { 'content-type': 'application/javascript' });
      res.end(BIG);
    });
    const s = await client(port, '/big');
    await sleep(STALL / 2);
    expect(lines).toEqual([]); // not before the stall time
    await sleep(STALL + 4 * SWEEP);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/stopped reading/);
    expect(resClosed).toBe(true); // what releases a budget reservation
    const got = await drain(s);
    expect(got.ended).toBe(true);
    expect(got.bytes).toBeLessThan(BIG.length);
  });

  it('leaves an SSE response alone however long its client does not read', async () => {
    const { port, lines } = await start((req, res) => {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.writeHead(200);
      res.write(BIG);
    });
    const s = await client(port, '/stream');
    await sleep(3 * STALL);
    expect(lines).toEqual([]);
    expect(s.destroyed).toBe(false);
    const got = await drain(s, 1500);
    expect(got.ended).toBe(false); // still open, still streaming
    expect(got.bytes).toBeGreaterThan(0);
  });

  it('leaves a slow client alone while its response keeps moving', async () => {
    const { port, lines } = await start((req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      let left = 64;
      const pump = () => {
        while (left > 0) {
          left -= 1;
          if (!res.write(BIG.subarray(0, MB))) { res.once('drain', pump); return; }
        }
        res.end();
      };
      pump();
    });
    const s = await client(port, '/slow');
    let bytes = 0;
    s.on('data', d => { bytes += d.length; });
    // Reads in short bursts, with gaps shorter than the stall time.
    for (let t = 0; t < 4 * STALL; t += STALL / 3) {
      s.resume(); await sleep(5); s.pause();
      await sleep(STALL / 3);
    }
    expect(lines).toEqual([]);
    expect(s.destroyed).toBe(false);
    expect(bytes).toBeGreaterThan(0);
  });

  it('leaves a response that has not written anything yet alone (a slow upstream)', async () => {
    const { port, lines } = await start((req, res) => {
      setTimeout(() => res.end('late'), 3 * STALL);
    });
    const s = await client(port, '/wait');
    await sleep(3 * STALL + 200);
    expect(lines).toEqual([]);
    s.resume();
    const body = await new Promise<string>(resolve => {
      let d = '';
      s.on('data', c => { d += c; if (d.endsWith('late')) resolve(d); });
    });
    expect(body).toMatch(/^HTTP\/1\.1 200/);
  });
});
