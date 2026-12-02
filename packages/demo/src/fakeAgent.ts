import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { DockerContainer, DockerImage, IncidentPortBusy } from '@fleetlight/shared';
import { sameToken } from './agentToken.js';
import type { ContainerDef, ImageDef, ServedInstance } from './fleet.js';
import type { MachineSim } from './simulator.js';

// A fake agent: the HTTP API the dashboard calls on a real agent
// (packages/agent/src/app.ts), answered from a MachineSim. Same gate as the
// real one: GET /api/health is open, everything else needs this machine's
// X-Agent-Token, checked before any body is read. /v1/proxy/<port>/... plays
// the model server: chat completions echo the prompt (streamed or not, at
// the instance's speed) and embeddings are deterministic vectors.

export interface FakeAgentOptions {
  sim: MachineSim;
  token: string;
  host: string;
  /** 0 picks a free port (tests). */
  port: number;
  version?: string;
  /** Multiplies every simulated delay; 0 answers at once (tests). */
  latencyScale?: number;
}

export interface FakeAgent {
  machineId: string;
  port: number;
  /** How busy the model servers were since the last call, 0..1. */
  takeLoad(): number;
  close(): Promise<void>;
}

const MB = 1024 * 1024;
const OBSERVE_MODE = 'observe mode: this demo agent does not run fixes';
const UNAUTHORIZED = { error: 'Missing or invalid X-Agent-Token. Only the dashboard can call this agent.' };
const EMBEDDING_DIMS = 768;

class HttpError extends Error {
  constructor(readonly status: number, readonly body: unknown) { super(`HTTP ${status}`); }
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req: http.IncomingMessage, limit: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, { error: 'request body too large' })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (size === 0) return resolve(undefined);
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new HttpError(400, { error: { message: 'request body is not valid JSON', type: 'invalid_request' } })); }
    });
    req.on('error', reject);
  });
}

const sleep = (ms: number) => (ms > 0 ? new Promise<void>(r => setTimeout(r, ms)) : Promise.resolve());

// ---- docker formatting, as `docker ps/images --format '{{json .}}'` reads ----

function dockerDate(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')} +0000 UTC`;
}

function dockerAgo(ms: number): string {
  const min = Math.floor(ms / 60_000);
  const h = Math.floor(min / 60);
  const d = Math.floor(h / 24);
  if (d >= 14) return `${Math.floor(d / 7)} weeks`;
  if (d >= 2) return `${d} days`;
  if (h >= 2) return `${h} hours`;
  if (min >= 2) return `${min} minutes`;
  return 'About a minute';
}

function container(c: ContainerDef, now: number): Omit<DockerContainer, 'machineId'> {
  return {
    id: c.id,
    name: c.name,
    image: c.image,
    status: c.state,
    statusText: c.state === 'running' ? `Up ${dockerAgo(c.changedAgoMs)}` : `Exited (${c.exitCode ?? 0}) ${dockerAgo(c.changedAgoMs)} ago`,
    ports: c.ports,
    createdAt: dockerDate(now - c.createdAgoMs),
  };
}

function image(i: ImageDef, now: number): Omit<DockerImage, 'machineId'> {
  return { id: i.id, repository: i.repository, tag: i.tag, size: i.size, createdAt: dockerDate(now - i.createdAgoMs) };
}

// ---- the model server behind /v1/proxy ----

interface ChatMessage { role?: unknown; content?: unknown }

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(p => (p && typeof p === 'object' && (p as { type?: unknown }).type === 'text' ? String((p as { text?: unknown }).text ?? '') : '[image]'))
      .join(' ');
  }
  return '';
}

function embedding(text: string): number[] {
  // Deterministic: the same text always gets the same unit vector.
  const out: number[] = [];
  let block = createHash('sha256').update(text).digest();
  for (let i = 0; out.length < EMBEDDING_DIMS; i++) {
    if (i > 0 && i % 32 === 0) block = createHash('sha256').update(block).digest();
    out.push(block[i % 32] / 127.5 - 1);
  }
  const norm = Math.sqrt(out.reduce((s, v) => s + v * v, 0)) || 1;
  return out.map(v => Math.round((v / norm) * 1e6) / 1e6);
}

export async function startFakeAgent(opts: FakeAgentOptions): Promise<FakeAgent> {
  const { sim } = opts;
  const machine = sim.machine;
  const expected = Buffer.from(opts.token);
  const version = opts.version ?? '0.1.0-demo';
  const scale = opts.latencyScale ?? 1;

  // Load accounting for MachineSim.tick(): busy milliseconds per window.
  let busyMs = 0;
  let windowStart = Date.now();
  const inflight = new Map<number, number>();
  const instanceAt = (port: number): ServedInstance | undefined => machine.instances.find(i => i.port === port);

  async function chat(res: http.ServerResponse, inst: ServedInstance, body: Record<string, unknown>): Promise<void> {
    const t0 = Date.now();
    const messages = Array.isArray(body.messages) ? (body.messages as ChatMessage[]) : [];
    const lastUser = [...messages].reverse().find(m => m.role === 'user');
    const prompt = messageText(lastUser?.content).replace(/\s+/g, ' ').trim();
    const model = typeof body.model === 'string' ? body.model : inst.modelNames[0];
    const maxTokens = typeof body.max_tokens === 'number' && body.max_tokens > 0 ? Math.floor(body.max_tokens) : 256;
    const words = `Echo from ${machine.name} (${inst.backend} :${inst.port}): ${prompt || '(empty prompt)'}`.split(' ');
    const tokens = words.slice(0, maxTokens).map((w, i) => (i === 0 ? w : ` ${w}`));
    const finish = words.length > maxTokens ? 'length' : 'stop';
    const promptTokens = Math.max(1, Math.ceil(messages.map(m => messageText(m.content)).join(' ').length / 4));
    const usage = { prompt_tokens: promptTokens, completion_tokens: tokens.length, total_tokens: promptTokens + tokens.length };
    const id = `chatcmpl-${randomBytes(12).toString('hex')}`;
    const created = Math.floor(t0 / 1000);

    // Concurrent requests share the server: each one slows the others a little.
    const busy = inflight.get(inst.port) ?? 0;
    inflight.set(inst.port, busy + 1);
    const slow = 1 + 0.12 * busy;
    const ttft = inst.ttftMs * (0.8 + Math.random() * 0.5) * slow * scale;
    const perToken = (1000 / inst.tokPerSec) * slow * scale;
    let aborted = false;
    res.on('close', () => { if (!res.writableEnded) aborted = true; });

    try {
      if (body.stream === true) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
        const chunk = (delta: Record<string, unknown>, finishReason: string | null) => ({
          id, object: 'chat.completion.chunk', created, model,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        });
        await sleep(ttft);
        if (aborted) return;
        send(chunk({ role: 'assistant', content: '' }, null));
        for (const t of tokens) {
          if (aborted) return;
          send(chunk({ content: t }, null));
          await sleep(perToken);
        }
        send(chunk({}, finish));
        const streamOptions = body.stream_options as { include_usage?: unknown } | undefined;
        if (streamOptions?.include_usage === true) send({ id, object: 'chat.completion.chunk', created, model, choices: [], usage });
        res.end('data: [DONE]\n\n');
      } else {
        await sleep(ttft + perToken * tokens.length);
        if (aborted) return;
        json(res, 200, {
          id, object: 'chat.completion', created, model,
          choices: [{ index: 0, message: { role: 'assistant', content: tokens.join('') }, finish_reason: finish }],
          usage,
        });
      }
    } finally {
      inflight.set(inst.port, (inflight.get(inst.port) ?? 1) - 1);
      busyMs += Date.now() - t0;
    }
  }

  async function embeddings(res: http.ServerResponse, inst: ServedInstance, body: Record<string, unknown>): Promise<void> {
    const t0 = Date.now();
    const raw = body.input;
    const inputs = (Array.isArray(raw) ? raw : [raw]).map(v => (typeof v === 'string' ? v : JSON.stringify(v ?? '')));
    await sleep((15 + 6 * inputs.length) * scale);
    const tokens = inputs.reduce((s, t) => s + Math.max(1, Math.ceil(t.length / 4)), 0);
    busyMs += Date.now() - t0;
    json(res, 200, {
      object: 'list',
      data: inputs.map((t, index) => ({ object: 'embedding', index, embedding: embedding(t) })),
      model: typeof body.model === 'string' ? body.model : inst.modelNames[0],
      usage: { prompt_tokens: tokens, total_tokens: tokens },
    });
  }

  async function proxy(req: http.IncomingMessage, res: http.ServerResponse, port: number, subpath: string): Promise<void> {
    const inst = instanceAt(port);
    // Like the real agent: only ports of detected model servers.
    if (!inst) throw new HttpError(403, { error: { message: `port ${port} is not a detected model server`, type: 'invalid_request' } });
    // /v1/proxy/<port>/<path> maps to <server>/v1/<path>; tolerate a doubled "v1/".
    const p = subpath.replace(/^v1\//, '');
    if (req.method === 'GET' && p === 'models') {
      const created = Math.floor((Date.now() - inst.startedAgoMs) / 1000);
      json(res, 200, { object: 'list', data: inst.modelNames.map(id => ({ id, object: 'model', created, owned_by: inst.backend })) });
      return;
    }
    if (req.method === 'POST' && (p === 'chat/completions' || p === 'embeddings')) {
      const body = await readBody(req, 25 * MB);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new HttpError(400, { error: { message: 'request body must be a JSON object', type: 'invalid_request' } });
      }
      if (p === 'embeddings') return embeddings(res, inst, body as Record<string, unknown>);
      return chat(res, inst, body as Record<string, unknown>);
    }
    throw new HttpError(404, { error: { message: `${req.method} /v1/${p} is not served by this demo model server`, type: 'not_found' } });
  }

  // Log lines for a service name, container id or container name. The key
  // comes from the URL: only own entries of the logs map count, so
  // "__proto__" or "constructor" cannot reach Object.prototype.
  const ownLogs = (k: string | undefined): string[] | undefined =>
    k !== undefined && Object.hasOwn(machine.logs, k) ? machine.logs[k] : undefined;

  function logs(req: http.IncomingMessage, res: http.ServerResponse, key: string, url: URL): void {
    const container = machine.docker?.containers.find(c => c.id === key || c.name === key);
    const known = !!container || machine.services.some(s => s.name === key);
    const lines = ownLogs(key) ?? ownLogs(container?.name) ?? (known ? [] : undefined);
    if (!lines) return json(res, 404, { error: `no logs for ${JSON.stringify(key)} on ${machine.name}` });
    const tail = Math.min(5000, Math.max(1, Number.parseInt(url.searchParams.get('tail') ?? '200', 10) || 200));
    if (url.searchParams.get('follow') !== 'true') {
      json(res, 200, { lines: lines.slice(-tail) });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const send = (line: string) => res.write(`data: ${JSON.stringify({ line, stream: 'stdout', timestamp: new Date().toISOString() })}\n\n`);
    for (const l of lines.slice(-tail)) send(l);
    // Keep the stream alive with the same lines, one every few seconds.
    let i = 0;
    const timer = setInterval(() => { if (lines.length) send(lines[i++ % lines.length]); }, 3_000);
    req.on('close', () => clearInterval(timer));
  }

  async function route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://agent.local');
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (method === 'GET' && path === '/api/health') return json(res, 200, { status: 'ok', version });

    // The gate, before any body is read.
    if (!sameToken(req.headers['x-agent-token'] as string | undefined, expected)) {
      res.setHeader('Connection', 'close');
      return json(res, 401, UNAUTHORIZED);
    }

    const proxyMatch = /^\/v1\/proxy\/(\d+)\/(.*)$/.exec(path);
    if (proxyMatch) return proxy(req, res, Number(proxyMatch[1]), proxyMatch[2]);

    const now = Date.now();
    if (method === 'GET') {
      switch (path) {
        case '/api/metrics': return json(res, 200, sim.metrics);
        case '/api/processes': return json(res, 200, sim.processSnapshot());
        case '/api/backends': return json(res, 200, sim.backends());
        case '/api/models': return json(res, 200, sim.models());
        case '/api/instances': return json(res, 200, sim.runningInstances());
        case '/api/services': return json(res, 200, machine.services);
        case '/api/ports': return json(res, 200, machine.ports);
        case '/api/network-services': return json(res, 200, machine.networkServices);
        case '/api/docker/containers':
          return json(res, 200, machine.docker ? { available: true, items: machine.docker.containers.map(c => container(c, now)) } : { available: false, items: [] });
        case '/api/docker/images':
          return json(res, 200, machine.docker ? { available: true, items: machine.docker.images.map(i => image(i, now)) } : { available: false, items: [] });
        case '/api/incidents': {
          const supervisor = machine.platform === 'darwin' ? 'launchd' : 'systemd';
          const watched = machine.services.filter(s => s.scope === 'user' || supervisor === 'systemd').length;
          return json(res, 200, {
            incidents: sim.incidents(),
            runs: [],
            fixesEnabled: [],
            observeMode: true,
            lastScanAt: sim.lastScanAt(),
            observed: { pm2: 0, launchd: supervisor === 'launchd' ? watched : 0, systemd: supervisor === 'systemd' ? watched : 0 },
          });
        }
        case '/api/incidents/precheck': {
          const ports = (url.searchParams.get('ports') ?? '').split(',').map(Number)
            .filter(p => Number.isInteger(p) && p > 0 && p < 65536).slice(0, 20);
          const answer: IncidentPortBusy[] = ports.map(port => {
            const inst = instanceAt(port);
            if (inst && (inst.backend === 'vllm' || inst.backend === 'llamacpp')) {
              const n = inflight.get(port) ?? 0;
              return { port, backend: inst.backend, busy: n, detail: `${n} request${n === 1 ? '' : 's'} in progress` };
            }
            return { port, ...(inst ? { backend: inst.backend } : {}), busy: null, detail: 'unknown: this server does not report requests in progress; check with the team' };
          });
          return json(res, 200, answer);
        }
      }
      const runMatch = /^\/api\/incidents\/runs\/([^/]+)$/.exec(path);
      if (runMatch) return json(res, 404, { error: 'run not found' });
      const containerLogs = /^\/api\/docker\/containers\/([^/]+)\/logs$/.exec(path);
      if (containerLogs) return logs(req, res, decodeURIComponent(containerLogs[1]), url);
      const serviceLogs = /^\/api\/services\/([^/]+)\/logs$/.exec(path);
      if (serviceLogs) return logs(req, res, decodeURIComponent(serviceLogs[1]), url);
    }

    if (method === 'POST' && path === '/api/actions') {
      await readBody(req, MB);
      return json(res, 200, { ok: false, error: 'This is a demo agent: it does not start, stop or restart anything.', durationMs: 0 });
    }
    if (method === 'POST' && path === '/api/incidents/fix') {
      await readBody(req, MB);
      return json(res, 403, { error: OBSERVE_MODE });
    }

    return json(res, 404, { error: `Not found: ${method} ${path}` });
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch(err => {
      if (res.headersSent) { res.destroy(); return; }
      if (err instanceof HttpError) json(res, err.status, err.body);
      else json(res, 500, { error: 'internal error in the demo agent' });
    });
  });
  // Bodies are small and local; a stuck client should not hold a socket forever.
  server.requestTimeout = 60_000;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host, () => { server.off('error', reject); resolve(); });
  });

  let closing: Promise<void> | null = null;
  return {
    machineId: machine.id,
    port: (server.address() as AddressInfo).port,
    takeLoad() {
      const now = Date.now();
      const elapsed = Math.max(1, now - windowStart);
      const load = Math.min(1, busyMs / elapsed);
      busyMs = 0;
      windowStart = now;
      return load;
    },
    close() {
      closing ??= new Promise<void>(resolve => {
        server.close(() => resolve());
        // Open keep-alive sockets and log streams would keep close() waiting.
        server.closeAllConnections();
      });
      return closing;
    },
  };
}
