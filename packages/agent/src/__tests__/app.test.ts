import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import http, { type Server } from 'http';
import type { AddressInfo } from 'net';
import { createApp, type AgentAppOptions } from '../app.js';

// Wiring test for the real agent app: every route except GET /api/health sits
// behind the token gate. Routes are enumerated from the Express router, so a
// route added later (above the gate or below it) is covered automatically.

const TOKEN = 'test-agent-token-0123456789abcdefghijklmn';

// No handler behind the gate runs in these tests; the incident service is never called.
const incidents = new Proxy({}, {
  get: () => () => { throw new Error('incident service called without a token'); },
}) as unknown as AgentAppOptions['incidents'];

const app = createApp({ agentToken: TOKEN, version: 'test', incidents });
let server: Server;
let port = 0;

beforeAll(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>(r => server.once('listening', () => r()));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => { await new Promise(r => server.close(r)); });

interface Layer {
  name: string;
  route?: { path: string | RegExp; methods: Record<string, boolean> };
}
const stack = (app as unknown as { _router: { stack: Layer[] } })._router.stack;

function samplePath(path: string | RegExp): string {
  if (path instanceof RegExp) {
    // The proxy route is the only regex route.
    expect(path.test('/v1/proxy/8081/models')).toBe(true);
    return '/v1/proxy/8081/models';
  }
  return path.replace(/:(\w+)/g, 'x1');
}

function request(method: string, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const withBody = ['POST', 'PUT', 'PATCH'].includes(method);
    // One connection per request (agent: false), so one odd method cannot
    // leave a shared keep-alive socket in a bad state for the next.
    const req = http.request({ host: '127.0.0.1', port, path, method, agent: false, headers: withBody ? { 'content-type': 'application/json' } : {} }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end(withBody ? '{}' : undefined);
  });
}

describe('agent app wiring', () => {
  const routes = stack
    .map((layer, index) => ({ layer, index }))
    .filter(({ layer }) => layer.route)
    .flatMap(({ layer, index }) => Object.keys(layer.route!.methods)
      // app.all() registers every HTTP method. Node's server hands CONNECT to a
      // 'connect' listener (there is none, so the socket closes): it never
      // reaches a route.
      .filter(m => m !== 'connect')
      .map(m => ({
        index,
        method: m === '_all' ? 'POST' : m.toUpperCase(),
        path: samplePath(layer.route!.path),
      })));
  const gateIndex = stack.findIndex(l => l.name === 'agentTokenGate');

  it('has the token gate, before the body parsers and every route but health', () => {
    expect(gateIndex).toBeGreaterThan(-1);
    expect(routes.length).toBeGreaterThan(15);
    const parsers = stack.map((l, i) => ({ l, i })).filter(({ l }) => l.name === 'jsonParser');
    expect(parsers.length).toBeGreaterThan(0);
    for (const { i } of parsers) expect(i).toBeGreaterThan(gateIndex);
    const aboveGate = routes.filter(r => r.index < gateIndex).map(r => `${r.method} ${r.path}`);
    expect(aboveGate).toEqual(['GET /api/health']);
  });

  it('answers 401 without the token on every route except GET /api/health', async () => {
    const seen: string[] = [];
    for (const r of routes) {
      const status = await request(r.method, r.path);
      seen.push(`${r.method} ${r.path} ${status}`);
      if ((r.method === 'GET' || r.method === 'HEAD') && r.path === '/api/health') expect(status).toBe(200);
      else expect(status, `${r.method} ${r.path}`).toBe(401);
    }
    // The enumeration covered the dangerous routes.
    expect(seen.join('\n')).toMatch(/POST \/api\/actions 401/);
    expect(seen.join('\n')).toMatch(/POST \/api\/incidents\/fix 401/);
    expect(seen.join('\n')).toMatch(/POST \/v1\/proxy\/8081\/models 401/);
  });
});
