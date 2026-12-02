#!/usr/bin/env node
// Production entry for the dashboard: a thin node:http server in front of
// Next's request handler, in the same process.
//
//   pnpm --filter dashboard build     # next build, then copies this file into the standalone output
//   node packages/dashboard/.next/standalone/packages/dashboard/server.mjs
//
// Why it exists: Next 14's middleware sandbox copies the whole body of every
// non-GET request into memory, without a limit, before any route code runs.
// Caps inside the routes (lib/readJsonBody.ts) come too late to bound memory.
// Here, the request head alone decides (bodyCaps.mjs):
//   - a body without a Content-Length gets 411;
//   - a Content-Length over the route's cap gets 413;
//   - a body that would take the bodies in flight past 64 MB gets 503;
//   - a body queued behind another response (HTTP pipelining) gets 503;
// and in each case the socket is closed without reading the body. Everything
// else goes to Next untouched, responses included (SSE streams through).
// A connection whose client stopped reading its response is closed after
// 30 s without progress (reapStalledWrites; SSE excepted).
//
// Environment: HOST (default 127.0.0.1), PORT (default 3030), DB_PATH
// (default ./fleetlight.db in the directory the server is started from), plus
// the dashboard's own settings (see src/lib/auth/config.ts). The generated
// standalone server.js is replaced by a shim that loads this file.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { admitRequest, createBodyBudget, nextVersionProblem, reapStalledWrites } from './bodyCaps.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
// Before the chdir below: a relative or default database path belongs to the
// directory the operator started from. Under `dir` (inside .next/) every
// build would delete it, and with it the block list, audit log and keys.
process.env.DB_PATH = path.resolve(process.env.DB_PATH || 'fleetlight.db');
process.env.NODE_ENV = 'production';
process.chdir(dir);

const hostname = process.env.HOST || '127.0.0.1';
const port = Number.parseInt(process.env.PORT || '3030', 10);

// The standalone build has no next.config.mjs; like the generated server.js,
// hand Next the config captured at build time.
const { config } = JSON.parse(readFileSync(path.join(dir, '.next', 'required-server-files.json'), 'utf8'));
process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(config);

const require = createRequire(import.meta.url);
const versionProblem = nextVersionProblem(require('next/package.json').version);
if (versionProblem) {
  console.error(versionProblem);
  process.exit(1);
}
const next = require('next');

// Receiving a request (head and body) must finish within these; they do not
// limit responses, so SSE streams stay open.
const REQUEST_TIMEOUT_MS = 60_000;
const HEADERS_TIMEOUT_MS = 20_000;

/** @param {{ status: number, error: string, headers?: Record<string, string> }} decision */
function reject(req, res, decision) {
  const body = JSON.stringify({ error: decision.error });
  res.writeHead(decision.status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    Connection: 'close',
    ...decision.headers,
  });
  // The body is never read: close the connection once the answer is out. (A
  // pipelined answer goes out after the ones ahead of it.)
  res.end(body, () => req.socket.destroy());
}

async function main() {
  // Runs src/instrumentation.ts, which exits when a secret is missing.
  const app = next({ dev: false, dir, hostname, port });
  await app.prepare();
  const handle = app.getRequestHandler();

  const forward = (req, res) => {
    handle(req, res).catch(err => {
      console.error('[server] request failed:', err);
      if (!res.headersSent) { res.statusCode = 500; res.end(); } else res.destroy();
    });
  };

  const budget = createBodyBudget();

  /**
   * Cap, pipelining, then budget (admitRequest). Returns true when the
   * request may go on to Next; a reserved share is released when its response
   * or socket closes.
   */
  const admit = (req, res) => {
    const decision = admitRequest(req, res, budget);
    if (decision.action === 'reject') { reject(req, res, decision); return false; }
    return true;
  };

  const server = http.createServer((req, res) => {
    if (admit(req, res)) forward(req, res);
  });

  // "Expect: 100-continue": decide before inviting the body.
  server.on('checkContinue', (req, res) => {
    if (!admit(req, res)) return;
    res.writeContinue();
    forward(req, res);
  });

  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  // Responses have no timeout (SSE, long model answers); a client that stops
  // reading one is cut off after STALLED_WRITE_MS without progress instead.
  reapStalledWrites(server);

  const keepAlive = Number.parseInt(process.env.KEEP_ALIVE_TIMEOUT || '', 10);
  if (Number.isFinite(keepAlive) && keepAlive >= 0) server.keepAliveTimeout = keepAlive;

  server.listen(port, hostname, () => {
    console.log(`Fleetlight dashboard listening on http://${hostname}:${port}\nDatabase: ${process.env.DB_PATH}`);
  });
  // Open SSE streams would keep close() waiting forever: drop them.
  const stop = () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
