import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import http, { type Server } from 'http';
import type { AddressInfo } from 'net';
import { ActionRequestSchema } from '@fleetlight/shared';
import { AGENT_TOKEN_HEADER, createRejectionLogger, requireToken } from '../auth.js';
import { createProxyHandler, PROXY_ROUTE } from '../proxy.js';
import { agentTokenProblem, parseAgentSettings } from '../settings.js';

const TOKEN = 'test-agent-token-0123456789abcdefghijklmn';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => new Promise(r => s.close(r))));
});

// A request whose path goes out byte for byte: fetch() would resolve "../"
// before sending, which hides exactly the attacks these tests are about.
function rawGet(base: string, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, path, method: 'GET', headers }, res => {
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function listen(app: express.Express): Promise<string> {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise<void>(r => server.once('listening', () => r()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('requireToken', () => {
  async function app(): Promise<string> {
    const a = express();
    a.use(requireToken(TOKEN));
    a.get('/api/health', (_req, res) => { res.json({ status: 'ok', version: 'test' }); });
    a.get('/api/processes', (_req, res) => { res.json({ secret: 'process list' }); });
    a.post('/api/actions', (_req, res) => { res.json({ ok: true }); });
    a.all(/^\/v1\/proxy\/.*/, (_req, res) => { res.json({ proxied: true }); });
    return listen(a);
  }

  it('requireToken leaves /api/health open and 401s everything else', async () => {
    const base = await app();
    expect((await fetch(`${base}/api/health`)).status).toBe(200);

    for (const [method, path] of [['GET', '/api/processes'], ['POST', '/api/actions'], ['POST', '/v1/proxy/8081/chat/completions'], ['GET', '/nope']]) {
      const attempts: Array<Record<string, string>> = [{}, { [AGENT_TOKEN_HEADER]: 'wrong' }, { [AGENT_TOKEN_HEADER]: TOKEN.slice(0, -1) }, { authorization: `Bearer ${TOKEN}` }];
      for (const headers of attempts) {
        const res = await fetch(`${base}${path}`, { method, headers });
        expect(res.status, `${method} ${path} ${JSON.stringify(headers)}`).toBe(401);
        const body = await res.json() as { error: string };
        expect(body.error).toMatch(/X-Agent-Token/);
      }
      const ok = await fetch(`${base}${path}`, { method, headers: { [AGENT_TOKEN_HEADER]: TOKEN } });
      expect(ok.status).not.toBe(401);
    }
  });

  it('only GET /api/health is open, not other methods or look-alike paths', async () => {
    const base = await app();
    expect((await fetch(`${base}/api/health`, { method: 'POST' })).status).toBe(401);
    expect((await fetch(`${base}/api/healthz`)).status).toBe(401);
    // Raw paths, sent unnormalised.
    for (const path of ['/api/health/../processes', '/api/health/..%2Fprocesses', '/api/health/', '/API/HEALTH/../processes']) {
      expect((await rawGet(base, path)).status, path).toBe(401);
    }
  });

  it('refuses to build a gate without a token, or with one shorter than 32 characters', () => {
    expect(() => requireToken('')).toThrow(/AGENT_TOKEN/);
    expect(() => requireToken('x'.repeat(31))).toThrow(/32/);
    expect(() => requireToken('x'.repeat(32))).not.toThrow();
  });
});

describe('/v1/proxy', () => {
  it('proxy rejects ports not detected as model servers', async () => {
    const calls: string[] = [];
    const a = express();
    a.use(express.json());
    a.all(PROXY_ROUTE, createProxyHandler({
      listInstances: async () => [{ port: 8081 }, { port: 11434 }],
      fetch: async (url) => { calls.push(String(url)); return new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }); },
    }));
    const base = await listen(a);

    // 5432 is listening on the host, but it is not a model server.
    const denied = await fetch(`${base}/v1/proxy/5432/models`);
    expect(denied.status).toBe(403);
    expect((await denied.json() as { error: { message: string } }).error.message).toMatch(/5432.*not a detected model server/);
    expect((await fetch(`${base}/v1/proxy/80/models`)).status).toBe(400);
    expect(calls).toEqual([]);

    const allowed = await fetch(`${base}/v1/proxy/8081/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm' }),
    });
    expect(allowed.status).toBe(200);
    expect(calls).toEqual(['http://127.0.0.1:8081/v1/chat/completions']);
  });

  it('rejects paths that escape /v1 on the model server, encoded or raw', async () => {
    const calls: string[] = [];
    const a = express();
    a.all(PROXY_ROUTE, createProxyHandler({
      listInstances: async () => [{ port: 11434 }],
      fetch: async (url, init) => {
        calls.push(String(url));
        expect(init?.redirect).toBe('manual');
        return new Response('{}', { headers: { 'content-type': 'application/json' } });
      },
    }));
    const base = await listen(a);

    for (const path of [
      '/v1/proxy/11434/..%2F..%2Fapi%2Ftags',
      '/v1/proxy/11434/../../api/tags',
      '/v1/proxy/11434/%2e%2e/%2e%2e/api/delete',
      '/v1/proxy/11434/models/..%5C..%5C..%5Capi%5Cpull',
      '/v1/proxy/11434/x%252F..%252F..%252Fapi%252Ftags',
      '/v1/proxy/11434/..',
    ]) {
      const res = await rawGet(base, path);
      expect(res.status, path).toBe(400);
      expect(res.body, path).toMatch(/\/v1/);
    }
    expect(calls).toEqual([]);

    // Ordinary OpenAI paths still go through, to /v1 on that port.
    expect((await rawGet(base, '/v1/proxy/11434/chat/completions')).status).toBe(200);
    expect((await rawGet(base, '/v1/proxy/11434/models/qwen3-8b')).status).toBe(200);
    expect(calls).toEqual(['http://127.0.0.1:11434/v1/chat/completions', 'http://127.0.0.1:11434/v1/models/qwen3-8b']);
  });

  it('never forwards the agent token to the model server', async () => {
    let forwarded: Headers | null = null;
    const a = express();
    a.use(express.json());
    a.all(PROXY_ROUTE, createProxyHandler({
      listInstances: async () => [{ port: 8081 }],
      fetch: async (_url, init) => { forwarded = new Headers(init?.headers); return new Response('{}'); },
    }));
    const base = await listen(a);
    await fetch(`${base}/v1/proxy/8081/models`, { headers: { [AGENT_TOKEN_HEADER]: TOKEN, authorization: 'Bearer backend-key' } });
    expect(forwarded!.get(AGENT_TOKEN_HEADER)).toBeNull();
    expect(forwarded!.get('authorization')).toBe('Bearer backend-key');
  });
});

describe('actions schema', () => {
  it('actions schema rejects run', () => {
    expect(ActionRequestSchema.safeParse({ kind: 'docker', action: 'run', target: 'alpine', args: { flags: '-v /:/host --privileged' } }).success).toBe(false);
    expect(ActionRequestSchema.safeParse({ kind: 'service', action: 'enable', target: 'sshd' }).success).toBe(false);
    for (const action of ['start', 'stop', 'restart']) {
      expect(ActionRequestSchema.safeParse({ kind: 'docker', action, target: 'support-bot' }).success).toBe(true);
    }
  });
});

describe('token-rejected log', () => {
  it('token-rejected log is rate-limited to once per minute', () => {
    const lines: string[] = [];
    let now = 1_000_000;
    const rejected = createRejectionLogger({ log: l => lines.push(l), now: () => now });

    // A push every 5 s for 2 minutes, plus registration retries.
    for (let t = 0; t < 120_000; t += 5_000) {
      now = 1_000_000 + t;
      rejected('http://127.0.0.1:3030/api/agents/metrics', 401);
    }
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/token rejected by dashboard/);
    expect(lines[0]).toMatch(/AGENT_TOKEN/);
    expect(lines[0]).not.toContain(TOKEN);

    now += 60_000;
    rejected('http://127.0.0.1:3030/api/agents/register', 401);
    expect(lines).toHaveLength(3);
  });
});

describe('AGENT_TOKEN at startup', () => {
  it('requires a token of at least 32 characters, like the dashboard secrets', () => {
    expect(agentTokenProblem(undefined)).toMatch(/AGENT_TOKEN is not set/);
    expect(agentTokenProblem('')).toMatch(/AGENT_TOKEN is not set/);
    const short = agentTokenProblem('changeme');
    expect(short).toMatch(/AGENT_TOKEN is 8 characters/);
    expect(short).toMatch(/at least 32/);
    expect(short).toMatch(/print-agent-token\.mjs/);
    expect(short).not.toContain('changeme');
    expect(agentTokenProblem('x'.repeat(31))).not.toBeNull();
    expect(agentTokenProblem('x'.repeat(43))).toBeNull();
  });
});

describe('agent settings', () => {
  it('reads AGENT_TOKEN, DASHBOARD_URL and MACHINE_ID from env first, then the config file', () => {
    const file = JSON.stringify({ agentToken: 'from-file', dashboardUrl: 'http://10.0.0.5:3030/', machineId: 'gpu-box-1' });
    expect(parseAgentSettings(file, {})).toEqual({ agentToken: 'from-file', dashboardUrl: 'http://10.0.0.5:3030', machineId: 'gpu-box-1' });
    expect(parseAgentSettings(file, { AGENT_TOKEN: 'from-env', DASHBOARD_URL: 'http://10.0.0.6:3030', MACHINE_ID: 'edge-node' }))
      .toEqual({ agentToken: 'from-env', dashboardUrl: 'http://10.0.0.6:3030', machineId: 'edge-node' });
    expect(parseAgentSettings(undefined, {})).toEqual({ agentToken: undefined, dashboardUrl: 'http://127.0.0.1:3030', machineId: undefined });
    expect(parseAgentSettings('{not json', { AGENT_TOKEN: '  ' })).toEqual({ agentToken: undefined, dashboardUrl: 'http://127.0.0.1:3030', machineId: undefined });
  });
});
