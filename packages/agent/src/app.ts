import express from 'express';
import { ActionRequestSchema } from '@fleetlight/shared';
import { collectMetrics } from './metrics/collector.js';
import { getTopProcesses } from './metrics/processes.js';
import { detectBackends } from './backends/detector.js';
import { getModels } from './backends/models.js';
import { detectModelInstances } from './backends/instances.js';
import { collectServices } from './services/collector.js';
import { collectListeningPorts } from './services/ports.js';
import { scanNetworkServices } from './services/networkScan.js';
import { collectContainers, collectImages } from './services/docker.js';
import { execAction } from './services/actions.js';
import { getContainerLogsStatic, getContainerLogsStream, getServiceLogsStatic, getServiceLogsStream } from './services/logs.js';
import { scanLocalModels } from './backends/scanner.js';
import type { createIncidentService } from './incidents/service.js';
import { requireToken } from './auth.js';
import { createProxyHandler, PROXY_ROUTE } from './proxy.js';

// The agent's HTTP API, built without listening so a test can check the
// wiring (index.ts does the listening). Its only side effect is an unref'd
// timer that prunes the action rate-limit map, so it never keeps a test
// process alive. The order is the security model: /api/health, then the
// token gate, then the body parsers, then every other route.

export interface AgentAppOptions {
  /** This machine's token; requireToken refuses anything shorter than 32 characters. */
  agentToken: string;
  version: string;
  incidents: ReturnType<typeof createIncidentService>;
}

export function createApp(opts: AgentAppOptions): express.Express {
  const { incidents } = opts;
  const app = express();
  app.disable('x-powered-by');
  // No CORS: browsers never call agents, only the dashboard does (server to server).


  // Health check: the only open route. Status and version only: the machine id
  // and dashboard URL it used to return were exactly what a registration
  // hijack needed.
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', version: opts.version });
  });

  // Everything below needs the X-Agent-Token. The gate runs before the body
  // parsers, so an unauthenticated caller cannot make the agent parse a body.
  app.use(requireToken(opts.agentToken));
  // 25 MB on the model proxy (vision payloads), 1 MB everywhere else.
  app.use('/v1/proxy', express.json({ limit: '25mb' }));
  app.use(express.json({ limit: '1mb' }));

  // Current metrics snapshot
  app.get('/api/metrics', async (_req, res) => {
    try {
      const metrics = await collectMetrics();
      res.json(metrics);
    } catch (err) {
      res.status(500).json({ error: 'Failed to collect metrics' });
    }
  });

  // Top processes by CPU / RAM / GPU. Cached ~4s in the collector.
  app.get('/api/processes', async (_req, res) => {
    try {
      const snapshot = await getTopProcesses();
      res.json(snapshot);
    } catch (err) {
      res.status(500).json({ error: 'Failed to collect processes' });
    }
  });

  // Detected backends
  app.get('/api/backends', async (_req, res) => {
    try {
      const backends = await detectBackends();
      res.json(backends);
    } catch (err) {
      res.status(500).json({ error: 'Failed to detect backends' });
    }
  });

  // Available models (backend-served)
  app.get('/api/models', async (_req, res) => {
    try {
      const models = await getModels();
      res.json(models);
    } catch (err) {
      res.status(500).json({ error: 'Failed to get models' });
    }
  });

  // Running inference endpoints — the unified detection feed. One row per (host, port).
  // This is the new source of truth for "what's running and on what ports", covering
  // process-scanned and docker-introspected endpoints alike.
  app.get('/api/instances', async (_req, res) => {
    try {
      const instances = await detectModelInstances();
      res.json(instances);
    } catch (err) {
      res.status(500).json({ error: 'Failed to detect model instances' });
    }
  });

  // Scan local filesystem for models (GGUF, HuggingFace cache, Ollama cache)
  app.get('/api/models/scan', (_req, res) => {
    try {
      const discovered = scanLocalModels();
      res.json(discovered);
    } catch (err) {
      res.status(500).json({ error: 'Failed to scan models' });
    }
  });

  // Reverse proxy to local model servers (/v1/proxy/{port}/...): see proxy.ts.
  app.all(PROXY_ROUTE, createProxyHandler({ listInstances: () => detectModelInstances() }));

  // Service monitor endpoints
  app.get('/api/services', async (_req, res) => {
    try {
      const services = await collectServices();
      res.json(services);
    } catch (err) {
      res.status(500).json({ error: 'Failed to collect services' });
    }
  });

  app.get('/api/ports', async (_req, res) => {
    try {
      const ports = await collectListeningPorts();
      res.json(ports);
    } catch (err) {
      res.status(500).json({ error: 'Failed to collect ports' });
    }
  });

  app.get('/api/network-services', async (_req, res) => {
    try {
      const result = await scanNetworkServices();
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: 'Failed to scan network services' });
    }
  });

  app.get('/api/docker/containers', async (_req, res) => {
    try {
      const result = await collectContainers();
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: 'Failed to list containers' });
    }
  });

  app.get('/api/docker/images', async (_req, res) => {
    try {
      const result = await collectImages();
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: 'Failed to list images' });
    }
  });

  // Simple per-IP rate limiter for actions (10/min) to reduce password brute-force risk
  const actionLimits = new Map<string, number[]>();
  const ACTION_LIMIT = 10;
  const ACTION_WINDOW_MS = 60_000;

  // Periodic GC so the map doesn't grow unboundedly on long-lived agents — entries
  // whose newest timestamp is outside the window are stale and safe to drop.
  setInterval(() => {
    const cutoff = Date.now() - ACTION_WINDOW_MS;
    for (const [ip, timestamps] of actionLimits.entries()) {
      const fresh = timestamps.filter(t => t > cutoff);
      if (fresh.length === 0) actionLimits.delete(ip);
      else if (fresh.length !== timestamps.length) actionLimits.set(ip, fresh);
    }
  }, 5 * 60_000).unref();

  // Shared by /api/actions and /api/incidents/fix: both can carry a sudo password.
  function allowAction(ip: string): boolean {
    const now = Date.now();
    const timestamps = (actionLimits.get(ip) || []).filter(t => now - t < ACTION_WINDOW_MS);
    if (timestamps.length >= ACTION_LIMIT) return false;
    timestamps.push(now);
    actionLimits.set(ip, timestamps);
    return true;
  }

  app.post('/api/actions', async (req, res) => {
    if (!allowAction(req.ip || 'unknown')) {
      res.status(429).json({ ok: false, error: 'Rate limit exceeded' });
      return;
    }

    const parsed = ActionRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: parsed.error.message });
      return;
    }

    // Log action (without password)
    const { password, ...logSafe } = parsed.data;
    console.log(`[action] ${JSON.stringify(logSafe)}`);

    const result = await execAction(parsed.data);

    // Strip any accidental password leakage from output
    if (password && result.output) {
      result.output = result.output.split(password).join('[REDACTED]');
    }
    if (password && result.error) {
      result.error = result.error.split(password).join('[REDACTED]');
    }

    res.json(result);
  });

  // === Incident playbooks ===

  app.get('/api/incidents', (_req, res) => {
    res.json(incidents.state());
  });

  app.post('/api/incidents/fix', async (req, res) => {
    if (!allowAction(req.ip || 'unknown')) {
      res.status(429).json({ error: 'Rate limit exceeded' });
      return;
    }
    const raw = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const requestedBy = typeof raw.requestedBy === 'string' ? raw.requestedBy : req.ip;
    const r = await incidents.startFix({ ...raw, ...(requestedBy ? { requestedBy } : {}) });
    if (r.status === 202) console.log(`[incidents] fix '${String(raw.fixId)}' for ${String(raw.incidentKey)} started by ${requestedBy ?? 'unknown'}`);
    res.status(r.status).json(r.body);
  });

  app.get('/api/incidents/runs/:runId', (req, res) => {
    const run = incidents.getRun(req.params.runId);
    if (!run) { res.status(404).json({ error: 'run not found' }); return; }
    res.json(run);
  });

  app.get('/api/incidents/precheck', async (req, res) => {
    const ports = String(req.query.ports ?? '').split(',').map(Number)
      .filter(p => Number.isInteger(p) && p > 0 && p < 65536).slice(0, 20);
    res.json(await incidents.precheck(ports));
  });

  // === Log endpoints ===

  // At most 5000 lines per request.
  function clampTail(raw: unknown): number {
    const n = parseInt(String(raw ?? ''), 10);
    return Number.isFinite(n) && n > 0 ? Math.min(n, 5000) : 200;
  }

  app.get('/api/docker/containers/:id/logs', async (req, res) => {
    const { id } = req.params;
    const tail = clampTail(req.query.tail);
    const follow = req.query.follow === 'true';

    if (follow) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      const child = getContainerLogsStream(id, tail);
      if (!child) {
        res.write(`data: ${JSON.stringify({ line: 'Error: Cannot start log stream', done: true })}\n\n`);
        res.end();
        return;
      }

      const onLine = (stream: 'stdout' | 'stderr') => (chunk: Buffer) => {
        for (const line of chunk.toString().split('\n')) {
          if (line) res.write(`data: ${JSON.stringify({ line, stream, timestamp: new Date().toISOString() })}\n\n`);
        }
      };

      child.stdout?.on('data', onLine('stdout'));
      child.stderr?.on('data', onLine('stderr'));
      child.on('close', () => { res.write(`data: ${JSON.stringify({ done: true })}\n\n`); res.end(); });
      child.on('error', () => { res.write(`data: ${JSON.stringify({ line: 'Stream error', done: true })}\n\n`); res.end(); });
      req.on('close', () => { child.kill(); });
    } else {
      const result = await getContainerLogsStatic(id, tail);
      res.json(result);
    }
  });

  app.get('/api/services/:name/logs', async (req, res) => {
    const { name } = req.params;
    const tail = clampTail(req.query.tail);
    const follow = req.query.follow === 'true';

    if (follow) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      const child = getServiceLogsStream(name, tail);
      if (!child) {
        res.write(`data: ${JSON.stringify({ line: 'Error: Cannot start log stream', done: true })}\n\n`);
        res.end();
        return;
      }

      const onLine = (stream: 'stdout' | 'stderr') => (chunk: Buffer) => {
        for (const line of chunk.toString().split('\n')) {
          if (line) res.write(`data: ${JSON.stringify({ line, stream, timestamp: new Date().toISOString() })}\n\n`);
        }
      };

      child.stdout?.on('data', onLine('stdout'));
      child.stderr?.on('data', onLine('stderr'));
      child.on('close', () => { res.write(`data: ${JSON.stringify({ done: true })}\n\n`); res.end(); });
      child.on('error', () => { res.write(`data: ${JSON.stringify({ line: 'Stream error', done: true })}\n\n`); res.end(); });
      req.on('close', () => { child.kill(); });
    } else {
      const result = await getServiceLogsStatic(name, tail);
      res.json(result);
    }
  });

  return app;
}
