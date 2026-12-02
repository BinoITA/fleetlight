import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, execFileSync, type ChildProcess } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import { randomBytes } from 'crypto';
import { tmpdir } from 'os';
import http from 'http';
import net from 'net';
import path from 'path';
import { hashPassword } from '../auth/password';
import { STALLED_WRITE_MS } from '../../../bodyCaps.mjs';

// Live test of the production entry: the built front server
// (.next/standalone/packages/dashboard/server.mjs, made by `pnpm build`) with
// generated secrets and a temp DB. Skipped when there is no build; fails when
// the build is older than the front-server sources.
//
// Next 14's middleware sandbox copies the whole body of every non-GET request
// into memory before any route code runs, so the size caps and the in-flight
// budget are enforced in front of Next.

const PKG = path.resolve(__dirname, '../../..');
const STANDALONE = path.join(PKG, '.next/standalone/packages/dashboard');
const SERVER = path.join(STANDALONE, 'server.mjs');
const MB = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 5_000; // a regression should fail fast, not hang

function staleBuildFiles(): string[] {
  const stale = ['server.mjs', 'bodyCaps.mjs'].filter(f =>
    !existsSync(path.join(STANDALONE, f))
    || readFileSync(path.join(STANDALONE, f), 'utf8') !== readFileSync(path.join(PKG, f), 'utf8'));
  // Next's generated server.js serves without the caps; the build must have
  // replaced it with the shim that loads server.mjs.
  const shim = path.join(STANDALONE, 'server.js');
  if (!existsSync(shim) || !readFileSync(shim, 'utf8').includes("import('./server.mjs')")) stale.push('server.js (not the server.mjs shim)');
  return stale;
}

// Skipped when there is no build, unless REQUIRE_LIVE=1 (CI), which fails instead.
const REQUIRE_LIVE = process.env.REQUIRE_LIVE === '1';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

const rssMB = (pid: number) => Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)]).toString().trim()) / 1024;

async function secretsEnv(home: string, port: number, extra: Record<string, string> = {}) {
  const password = randomBytes(18).toString('base64url');
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    ADMIN_PASSWORD_HASH: await hashPassword(password),
    SESSION_SECRET: randomBytes(32).toString('base64url'),
    FLEET_SECRET: randomBytes(32).toString('base64url'),
    API_KEY: `fl_${randomBytes(32).toString('base64url')}`,
    HOST: '127.0.0.1',
    PORT: String(port),
    ...extra,
  };
  return { env, password };
}

/** Starts the built server.mjs; resolves once /api/health answers 200. */
async function startServer(env: Record<string, string>, cwd?: string): Promise<{ child: ChildProcess; logs: () => string }> {
  let logs = '';
  // A minimal environment on purpose: only what the server needs. (Next's
  // types make NODE_ENV required on ProcessEnv; server.mjs sets it itself.)
  const child = spawn(process.execPath, [SERVER], { env: env as unknown as NodeJS.ProcessEnv, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout?.on('data', d => { logs += d; });
  child.stderr?.on('data', d => { logs += d; });
  const deadline = Date.now() + 30_000;
  for (;;) {
    const ok = await new Promise<boolean>(resolve => {
      const req = http.get({ host: '127.0.0.1', port: Number(env.PORT), path: '/api/health', agent: false, timeout: 1000 }, res => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => { req.destroy(); resolve(false); });
    });
    if (ok) break;
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`front server did not start:\n${logs}`);
    await new Promise(r => setTimeout(r, 200));
  }
  return { child, logs: () => logs };
}

describe.skipIf(!existsSync(SERVER) && !REQUIRE_LIVE)('front server (live, built standalone server.mjs)', () => {
  let child: ChildProcess;
  let logs: () => string = () => '';
  let port = 0;
  let tmp = '';
  let password = '';
  let cookie = '';

  function request(method: string, p: string, opts: { headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: opts.headers, agent: false }, res => {
        let body = '';
        res.on('data', c => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error(`${method} ${p}: no answer within ${REQUEST_TIMEOUT_MS} ms`)));
      req.on('error', reject);
      req.end(opts.body);
    });
  }

  interface Outcome { status: number | null; headers: http.IncomingHttpHeaders; body: string; err: string | null; bodyBytesWhenAnswered: number | null; written: number; ms: number }

  /**
   * Sends the request head, then (with streamBytes > 0) body bytes right
   * away, as fast as the socket takes them, until an answer or a reset. A
   * client that streams may see the reset (EPIPE/ECONNRESET) before it can
   * read the 413: both count as refused, if they come quickly.
   */
  function headThenBody(p: string, headers: Record<string, string>, streamBytes = 0): Promise<Outcome> {
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      let written = 0;
      let answered: number | null = null;
      let settled = false;
      const chunk = Buffer.alloc(64 * 1024, 0x20);
      const settle = (o: Omit<Outcome, 'written' | 'ms' | 'bodyBytesWhenAnswered'>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        req.destroy();
        resolve({ ...o, bodyBytesWhenAnswered: answered, written, ms: Date.now() - t0 });
      };
      const timer = setTimeout(() => { if (!settled) { settled = true; req.destroy(); reject(new Error(`POST ${p}: no answer or reset within ${REQUEST_TIMEOUT_MS} ms`)); } }, REQUEST_TIMEOUT_MS);
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: p, headers, agent: false });
      req.on('response', res => {
        answered = written;
        let body = '';
        res.on('data', c => { body += c; });
        const done = () => settle({ status: res.statusCode ?? 0, headers: res.headers, body, err: null });
        res.on('end', done);
        res.on('close', done);
      });
      req.on('error', err => settle({ status: null, headers: {}, body: '', err: (err as NodeJS.ErrnoException).code ?? err.message }));
      req.flushHeaders();
      const pump = () => {
        while (!settled && answered === null && written < streamBytes) {
          written += chunk.length;
          if (!req.write(chunk)) { req.once('drain', pump); return; }
        }
      };
      if (streamBytes > 0) pump();
    });
  }

  /**
   * One raw connection: writes the payload, collects what comes back until
   * `enough(data)`, the server closes the connection, or `ms` pass.
   */
  function rawExchange(payload: string, enough: (data: string) => boolean = () => false, ms = REQUEST_TIMEOUT_MS): Promise<{ data: string; closed: boolean }> {
    return new Promise(resolve => {
      const s = net.connect(port, '127.0.0.1');
      let data = '';
      let settled = false;
      const finish = (closed: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        s.destroy();
        resolve({ data, closed });
      };
      const timer = setTimeout(() => finish(false), ms);
      s.on('data', d => { data += d; if (enough(data)) finish(false); });
      s.on('error', () => { /* a reset counts as closed */ });
      s.on('close', () => finish(true));
      s.write(payload);
    });
  }
  const statusesOf = (data: string) => data.split('\r\n').filter(l => /^HTTP\/1\.1 \d{3} /.test(l)).map(l => l.slice(9, 12));

  /** The largest public static chunk of the build (about 230 KB): anyone may GET it. */
  function bigStaticChunk(): string {
    const dir = path.join(STANDALONE, '.next/static/chunks');
    const [big] = readdirSync(dir).filter(f => f.endsWith('.js'))
      .sort((a, b) => statSync(path.join(dir, b)).size - statSync(path.join(dir, a)).size);
    return `/_next/static/chunks/${big}`;
  }

  const refusedQuickly = (o: Outcome, status: number) => {
    expect(o.ms).toBeLessThan(REQUEST_TIMEOUT_MS);
    if (o.status !== null) expect(o.status).toBe(status);
    else expect(['EPIPE', 'ECONNRESET']).toContain(o.err);
    // The server closed the connection long before the client got far.
    expect(o.written).toBeLessThan(32 * MB);
  };

  beforeAll(async () => {
    if (!existsSync(SERVER)) throw new Error('No build found: run pnpm build. (REQUIRE_LIVE=1 makes the live tests mandatory.)');
    const stale = staleBuildFiles();
    if (stale.length) throw new Error(`Stale build: ${stale.join(', ')} in .next/standalone differ from the source. Run pnpm build.`);
    tmp = mkdtempSync(path.join(tmpdir(), 'fleetlight-front-'));
    port = await freePort();
    const s = await secretsEnv(tmp, port, { DB_PATH: path.join(tmp, 'fleetlight.db') });
    password = s.password;
    ({ child, logs } = await startServer(s.env));
  }, 40_000);

  afterAll(() => {
    child?.kill('SIGTERM');
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  it('logs where it listens', () => {
    expect(logs()).toContain(`http://127.0.0.1:${port}`);
  });

  it('(a, b, e) refuses oversize and chunked bodies before any body byte, and RSS stays flat', async () => {
    const pid = child.pid!;
    const before = rssMB(pid);
    let peak = before;
    const sampler = setInterval(() => { try { peak = Math.max(peak, rssMB(pid)); } catch { /* exited */ } }, 50);
    try {
      // (a) Content-Length 256 MB, headers only.
      const a = await headThenBody('/api/machines', { 'content-type': 'application/json', 'content-length': String(256 * MB) });
      expect(a.status).toBe(413);
      expect(JSON.parse(a.body)).toEqual({ error: 'Request body too large' });
      expect(a.bodyBytesWhenAnswered).toBe(0);

      // (b) chunked, headers only.
      const b = await headThenBody('/api/auth/login', { 'content-type': 'application/json', 'transfer-encoding': 'chunked' });
      expect(b.status).toBe(411);
      expect(JSON.parse(b.body)).toEqual({ error: 'Content-Length required' });
      expect(b.bodyBytesWhenAnswered).toBe(0);

      // The same two with a client that streams 64 MB from the first moment.
      refusedQuickly(await headThenBody('/api/agents/metrics', { 'content-type': 'application/json', 'x-agent-token': 'A'.repeat(43), 'content-length': String(256 * MB) }, 64 * MB), 413);
      refusedQuickly(await headThenBody('/api/machines', { 'content-type': 'application/json', 'transfer-encoding': 'chunked' }, 64 * MB), 411);
    } finally {
      clearInterval(sampler);
    }
    const after = rssMB(pid);
    // (e)
    expect(peak - before).toBeLessThan(50);
    expect(after - before).toBeLessThan(50);
    console.log(`[front server live] caps: RSS before ${before.toFixed(0)} MB, peak ${peak.toFixed(0)} MB, after ${after.toFixed(0)} MB`);
  }, 60_000);

  it('(c) a normal login POST still works', async () => {
    const res = await request('POST', '/api/auth/login', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    expect(res.status).toBe(200);
    const setCookie = res.headers['set-cookie']?.[0] ?? '';
    expect(setCookie).toMatch(/^fleetlight_session=v1\./);
    cookie = setCookie.split(';')[0];
    expect((await request('GET', '/api/machines', { headers: { cookie } })).status).toBe(200);
  }, 30_000);

  it('(d) SSE still streams: the first event arrives while the response stays open', async () => {
    expect(cookie).not.toBe('');
    const first = await new Promise<{ status: number; chunk: string; complete: boolean }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: '/api/state/stream', headers: { cookie }, agent: false }, res => {
        res.once('data', c => {
          resolve({ status: res.statusCode ?? 0, chunk: String(c), complete: res.complete });
          req.destroy();
        });
      });
      req.on('error', err => { if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err); });
      req.setTimeout(REQUEST_TIMEOUT_MS, () => reject(new Error(`no SSE event within ${REQUEST_TIMEOUT_MS} ms`)));
      req.end();
    });
    expect(first.status).toBe(200);
    expect(first.chunk).toMatch(/^data: /);
    expect(first.complete).toBe(false);
  }, 30_000);

  it('passes body-less requests through to Next (a browser DELETE reaches the middleware)', async () => {
    const res = await request('DELETE', '/api/machines/gpu-box-1');
    expect(res.status).toBe(401);
    expect(JSON.parse(res.body).error).toMatch(/Not signed in/);
  });

  it('caps the bodies in flight at 64 MB in total: the rest get 503 while health stays 200', async () => {
    const pid = child.pid!;
    const before = rssMB(pid);
    let peak = before;
    const sampler = setInterval(() => { try { peak = Math.max(peak, rssMB(pid)); } catch { /* exited */ } }, 50);
    const N = 8; // 8 x 25 MB = 200 MB declared
    const sockets: net.Socket[] = [];
    const closed: boolean[] = Array(N).fill(false);
    try {
      // Each client sends the head and all but the last body byte, then waits.
      await Promise.all(Array.from({ length: N }, (_, i) => new Promise<void>(resolve => {
        const s = net.connect(port, '127.0.0.1');
        sockets.push(s);
        s.on('error', () => resolve());
        s.on('close', () => { closed[i] = true; resolve(); });
        s.write(`POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${25 * MB}\r\n\r\n`);
        const piece = Buffer.alloc(64 * 1024, 0x20);
        let sent = 0;
        const target = 25 * MB - 1;
        const pump = () => {
          while (sent < target && !s.destroyed) {
            const len = Math.min(piece.length, target - sent);
            sent += len;
            if (!s.write(len === piece.length ? piece : piece.subarray(0, len))) { s.once('drain', pump); return; }
          }
          resolve();
        };
        pump();
      })));
      await new Promise(r => setTimeout(r, 1000));

      // 64 MB holds two 25 MB bodies; the third would pass the budget. The
      // refused ones are answered 503 and closed at once (a client still
      // streaming may only see the reset); the two admitted stay open.
      expect(closed.filter(c => !c).length).toBe(2);
      expect(closed.filter(c => c).length).toBe(N - 2);
      // GETs are not counted: health still answers.
      expect((await request('GET', '/api/health')).status).toBe(200);
      // The budget counts bytes: 14 MB is still free, so a small write goes
      // through (401: no session), while another 25 MB one does not.
      expect((await request('POST', '/api/auth/login', { headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(401);
      const busy = await headThenBody('/v1/chat/completions', { 'content-type': 'application/json', 'content-length': String(25 * MB) });
      expect(busy.status).toBe(503);
      expect(JSON.parse(busy.body)).toEqual({ error: 'Server busy, try again shortly' });
      expect(busy.headers['retry-after']).toBe('2');
      expect(busy.headers.connection).toBe('close');
    } finally {
      clearInterval(sampler);
      for (const s of sockets) s.destroy();
    }
    // Aborting the held uploads releases their share (on close): a full
    // 25 MB request goes through to Next again (401: no API key).
    await new Promise(r => setTimeout(r, 500));
    const big = await request('POST', '/v1/chat/completions', { headers: { 'content-type': 'application/json' }, body: ' '.repeat(25 * MB) });
    expect(big.status).toBe(401);
    const after = rssMB(pid);
    console.log(`[front server live] budget: RSS before ${before.toFixed(0)} MB, peak ${peak.toFixed(0)} MB, after ${after.toFixed(0)} MB`);
    expect(peak - before).toBeLessThan(200);
  }, 60_000);

  it('a pipelined request behind a refused one does not keep its budget share', async () => {
    // One write per connection: a chunked POST (refused 411, socket closed),
    // then the head of a 25 MB POST that is admitted, reserves 25 MB, and
    // queues its response behind the 411 on a socket that is about to close.
    const lead = 'POST /api/machines HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n';
    const v1Head = `POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${25 * MB}\r\n\r\n`;
    const answers = await Promise.all(Array.from({ length: 3 }, () => new Promise<string>(resolve => {
      const s = net.connect(port, '127.0.0.1');
      let data = '';
      const timer = setTimeout(() => { s.destroy(); resolve(`${data}<timeout>`); }, REQUEST_TIMEOUT_MS);
      s.on('data', d => { data += d; });
      s.on('error', () => { /* reset after the 411 */ });
      s.on('close', () => { clearTimeout(timer); resolve(data); });
      s.write(lead + v1Head);
    })));
    for (const a of answers) expect(a).toMatch(/^HTTP\/1\.1 411/);
    await new Promise(r => setTimeout(r, 1000));

    // A fresh 25 MB head must be admitted (no answer while it waits for its
    // body), not refused with 503 by leaked reservations.
    const fresh = await new Promise<string>(resolve => {
      const s = net.connect(port, '127.0.0.1');
      let data = '';
      s.on('data', d => { data += d; });
      s.on('error', () => { /* destroyed below */ });
      s.write(v1Head);
      setTimeout(() => { s.destroy(); resolve(data); }, 1000);
    });
    expect(fresh).not.toMatch(/^HTTP\/1\.1 503/);
    expect(fresh).toBe('');
    await new Promise(r => setTimeout(r, 300));
    const login = await request('POST', '/api/auth/login', { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
    expect(login.status).toBe(200);
  }, 30_000);

  it('a stalled pipeline cannot hold the budget: a body queued behind another response reserves nothing', async () => {
    // The hold: pipelined GETs of a public static chunk, then a POST with a
    // body that is sent in full, and the client never reads. The GET answers
    // fill both socket buffers, so the response ahead never finishes, the
    // POST's response never gets the socket and the socket stays open: a
    // reservation for that POST would be held for as long as the client
    // likes. 25 + 25 + 14 MB is the whole 64 MB budget.
    const getBig = `GET ${bigStaticChunk()} HTTP/1.1\r\nHost: x\r\n\r\n`;
    const attackers: net.Socket[] = [];
    const closed: boolean[] = [];
    try {
      for (const [i, n] of [25 * MB, 25 * MB, 14 * MB].entries()) {
        const s = net.connect(port, '127.0.0.1');
        attackers.push(s);
        closed[i] = false;
        s.on('error', () => { /* destroyed below */ });
        s.on('close', () => { closed[i] = true; });
        await new Promise(r => s.once('connect', r));
        s.pause(); // never read
        s.write(getBig.repeat(80) + `POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${n}\r\n\r\n`);
        s.write(Buffer.alloc(n, 0x20)); // the whole body, at once
      }
      await new Promise(r => setTimeout(r, 1500));
      expect(closed).toEqual([false, false, false]);
      // With all three still connected, a 2-byte write still fits the budget
      // and reaches the route (401: wrong password), not 503.
      const login = await request('POST', '/api/auth/login', { headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(login.status).toBe(401);
      expect(closed).toEqual([false, false, false]);
    } finally {
      for (const s of attackers) s.destroy();
    }
  }, 30_000);

  it('answers a pipelined request that brings a body 503 (Retry-After: 2, Connection: close), and still serves pipelined body-less ones', async () => {
    const both = await rawExchange(
      'GET /api/health HTTP/1.1\r\nHost: x\r\n\r\n'
      + 'POST /api/auth/login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}',
    );
    expect(statusesOf(both.data)).toEqual(['200', '503']);
    const busy = both.data.slice(both.data.indexOf('HTTP/1.1 503'));
    expect(busy).toMatch(/\r\nretry-after: 2\r\n/i);
    expect(busy).toMatch(/\r\nconnection: close\r\n/i);
    expect(busy.split('\r\n\r\n')[1]).toBe('{"error":"Server busy, try again shortly"}');
    expect(both.closed).toBe(true);

    // Without a body (a browser DELETE), a pipelined request reaches Next.
    const bodyless = await rawExchange(
      'GET /api/health HTTP/1.1\r\nHost: x\r\n\r\nDELETE /api/machines/gpu-box-1 HTTP/1.1\r\nHost: x\r\n\r\n',
      d => statusesOf(d).length === 2 && /(\}|\r\n0\r\n\r\n)$/.test(d), // plain or chunked body end
    );
    expect(statusesOf(bodyless.data)).toEqual(['200', '401']);
  }, 15_000);

  it('30 pipelined GETs add no socket listener per request (no MaxListenersExceededWarning)', async () => {
    const from = logs().length;
    const { data } = await rawExchange('GET /api/health HTTP/1.1\r\nHost: x\r\n\r\n'.repeat(30), d => statusesOf(d).length === 30);
    expect(statusesOf(data)).toEqual(Array(30).fill('200'));
    await new Promise(r => setTimeout(r, 300)); // warnings are printed on a later tick
    expect(logs().slice(from)).not.toMatch(/MaxListenersExceeded/);
  });

  it(`closes a connection whose client stopped reading, ${STALLED_WRITE_MS / 1000} s after its writes stopped moving`, async () => {
    // GET responses pile up unread, so the socket's write buffer stays full:
    // nothing else ever ends such a connection (no timeout covers responses).
    const s = net.connect(port, '127.0.0.1');
    s.on('error', () => { /* destroyed below */ });
    await new Promise(r => s.once('connect', r));
    s.pause();
    const from = logs().length;
    const t0 = Date.now();
    s.write(`GET ${bigStaticChunk()} HTTP/1.1\r\nHost: x\r\n\r\n`.repeat(80));
    try {
      // The server says when it gives up on the connection.
      let reapedAfter = -1;
      while (Date.now() - t0 < STALLED_WRITE_MS + 15_000) {
        if (/stopped reading/.test(logs().slice(from))) { reapedAfter = Date.now() - t0; break; }
        await new Promise(r => setTimeout(r, 200));
      }
      expect(reapedAfter).toBeGreaterThanOrEqual(STALLED_WRITE_MS);
      expect(reapedAfter).toBeLessThan(STALLED_WRITE_MS + 15_000);
      // The client, reading again, gets what was already in flight, then the end.
      let received = 0;
      const ended = await new Promise<boolean>(resolve => {
        const timer = setTimeout(() => resolve(false), REQUEST_TIMEOUT_MS);
        s.on('data', d => { received += d.length; });
        s.on('close', () => { clearTimeout(timer); resolve(true); });
        s.resume();
      });
      expect(ended).toBe(true);
      expect(received).toBeLessThan(80 * 200 * 1024);
    } finally {
      s.destroy();
    }
  }, STALLED_WRITE_MS + 40_000);

  it('refuses to start without secrets, through the same entry', () => {
    let out = '';
    let code = 0;
    try {
      const env = { PATH: process.env.PATH ?? '', HOME: tmp, HOST: '127.0.0.1', PORT: String(port + 1), DB_PATH: path.join(tmp, 'other.db') };
      execFileSync(process.execPath, [SERVER], { env: env as unknown as NodeJS.ProcessEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 });
    } catch (e) {
      const err = e as { status?: number; stdout?: string; stderr?: string };
      code = err.status ?? -1;
      out = `${err.stdout ?? ''}${err.stderr ?? ''}`;
    }
    expect(code).toBe(1);
    expect(out).toMatch(/Missing: ADMIN_PASSWORD_HASH, SESSION_SECRET, FLEET_SECRET, API_KEY\./);
  }, 40_000);

  it('without DB_PATH, keeps the database in the directory it was started from, not under .next/', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fleetlight-cwd-'));
    const p2 = await freePort();
    const { env } = await secretsEnv(dir, p2);
    const strayDb = path.join(STANDALONE, 'fleetlight.db');
    rmSync(strayDb, { force: true });
    const server = await startServer(env, dir);
    try {
      for (let i = 0; i < 20 && !server.logs().includes('Database:'); i++) await new Promise(r => setTimeout(r, 100));
      // macOS temp dirs sit behind the /var -> /private/var symlink.
      expect(server.logs()).toMatch(new RegExp(`Database: (/private)?${path.join(dir, 'fleetlight.db').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
      expect(existsSync(path.join(dir, 'fleetlight.db'))).toBe(true);
      expect(existsSync(strayDb)).toBe(false);
    } finally {
      server.child.kill('SIGTERM');
      rmSync(dir, { recursive: true, force: true });
    }
  }, 40_000);

  it('applies brand.json from the directory of DB_PATH: name, accent and logo, open without a session', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fleetlight-brand-'));
    const p2 = await freePort();
    writeFileSync(path.join(dir, 'brand.json'), JSON.stringify({ name: 'Acme Fleet', accent: '#ff0000', logo: 'logo.svg' }));
    writeFileSync(path.join(dir, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const { env } = await secretsEnv(dir, p2, { DB_PATH: path.join(dir, 'fleetlight.db') });
    const server = await startServer(env, dir);
    const get = async (p: string) => fetch(`http://127.0.0.1:${p2}${p}`, { redirect: 'manual' });
    try {
      const login = await (await get('/login')).text();
      expect(login).toContain('Acme Fleet');
      expect(login).toContain('--brand-accent:255 0 0');
      expect(login).toContain('/brand/logo');
      expect(login).toContain('<title>Sign in · Acme Fleet</title>');
      const logo = await get('/brand/logo');
      expect(logo.status).toBe(200);
      expect(logo.headers.get('content-type')).toBe('image/svg+xml');
      expect((await get('/brand/favicon')).status).toBe(404);
      expect((await get('/brand/secret')).status).toBe(404);
      // No favicon configured: /favicon.ico leads to the neutral default.
      const ico = await get('/favicon.ico');
      expect(ico.status).toBe(307);
      expect(ico.headers.get('location')).toBe('/brand/default-favicon.svg');
      expect((await get('/brand/default-favicon.svg')).status).toBe(200);
    } finally {
      server.child.kill('SIGTERM');
      rmSync(dir, { recursive: true, force: true });
    }
  }, 40_000);
});
