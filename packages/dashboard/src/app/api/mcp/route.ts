import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { readActiveAlerts } from '@/lib/alerts/evaluator';
import { listGateways, getAllStatuses as getAllGatewayStatuses } from '@/lib/litellm/probe';
import { isEmbeddingModel } from '@/lib/modelKind';
import { clientOrigin, listRunningModels } from '@/lib/mcpEndpoints';
import { chatCompletion, embeddings } from '@/lib/gateway';
import { listMachineStatuses } from '@/lib/machineStatus';
import { getBrand } from '@/lib/brand';
import pkg from '../../../../package.json';

// Minimal Model Context Protocol server. JSON-RPC 2.0 over HTTP, no session
// state — each POST is its own request/response. Implements just the methods
// MCP clients (Claude Desktop, mcp-cli, etc.) call:
//
//   initialize          — handshake; returns server capabilities
//   notifications/initialized — client done bootstrapping (no response)
//   tools/list          — enumerate exposed tools
//   tools/call          — execute a tool
//
// Tools:
//   - <mcpName>.list_models     : enumerate the fleet's currently-running models
//   - <mcpName>.chat            : run a chat completion through our /v1 gateway
//   - <mcpName>.embeddings      : compute embeddings through our /v1 gateway
//   - <mcpName>.fleet_status    : machines + load + uptime + notes + active alerts
//   - <mcpName>.recommend_model : running models ranked by benchmark speed + host load
//
// External clients point their MCP HTTP transport at <dashboard origin>/api/mcp
// and send the API key: `Authorization: Bearer <API_KEY>` (middleware.ts).
//
// Tools call the gateway and the machine list in-process (lib/gateway.ts,
// lib/machineStatus.ts). They used to call this server back over HTTP at the
// request's own origin, which came from the Host header: a forged Host made
// the dashboard send prompts to another host.

const PROTOCOL_VERSION = '2024-11-05';
// Tool names are "<mcpName>.<tool>"; mcpName comes from brand.json.
// The version is the dashboard package's, inlined at build time.
const serverInfo = () => ({ name: getBrand().mcpName, version: pkg.version });

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: number | string | null;
  method: string;
  params?: Record<string, unknown>;
}

interface ToolDef {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
}

function buildTools(p: string): ToolDef[] {
  return [
  {
    name: `${p}.list_models`,
    description: 'List the models currently running on any fleet host. Returns name, machine, backend, and an OpenAI-compatible endpoint base (the host\'s own port, or the dashboard gateway for hosts behind a tunnel). Prefer calling models through the gateway or ' + p + '.chat.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: `${p}.chat`,
    description: 'Run a one-shot chat completion against a fleet-hosted model. The model name must be one returned by ' + p + '.list_models. Non-streaming. Returns the assistant\'s reply text.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'Model id (e.g. unsloth/Qwen2.5-7B-Instruct)' },
        prompt: { type: 'string', description: 'User message to send.' },
        system: { type: 'string', description: 'Optional system prompt.' },
        max_tokens: { type: 'number', description: 'Optional cap on response length.' },
        temperature: { type: 'number', description: 'Sampling temperature (default 0.7).' },
      },
      required: ['model', 'prompt'],
    },
  },
  {
    name: `${p}.embeddings`,
    description: 'Compute embeddings with a fleet-hosted embedding model via the /v1 gateway. Returns the raw vectors — use only when you actually need them (they are large). Max 32 inputs per call.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'Embedding model id (one returned by ' + p + '.list_models).' },
        input: { description: 'A string, or an array of up to 32 strings, to embed.' },
      },
      required: ['model', 'input'],
    },
  },
  {
    name: `${p}.fleet_status`,
    description: 'One-shot health overview of the fleet: every machine with online status, CPU/GPU/RAM/disk load, uptime, operator notes, and model count — plus the LiteLLM gateways (per site: reachable, ready, healthy/unhealthy deployments, the client base_url) and all currently-firing alerts. Call this first when asked anything about the fleet\'s state.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: `${p}.recommend_model`,
    description: 'Rank the currently-running models by measured generation speed (benchmark tok/s + TTFT) and host load, optionally filtered by a task hint like "vision", "embeddings", or "coding". Use this to pick which fleet model to call through the gateway.',
    inputSchema: {
      type: 'object',
      properties: {
        hint: { type: 'string', description: 'Optional task hint. Recognized modalities: vision/image, embeddings, coding. Anything else just returns the full speed ranking.' },
      },
    },
  },
  ];
}

async function runChatTool(args: Record<string, unknown>): Promise<string> {
  const model = typeof args.model === 'string' ? args.model : null;
  const prompt = typeof args.prompt === 'string' ? args.prompt : null;
  if (!model || !prompt) throw new Error('chat requires {model, prompt}');
  const system = typeof args.system === 'string' ? args.system : undefined;
  const max_tokens = typeof args.max_tokens === 'number' ? args.max_tokens : 1024;
  const temperature = typeof args.temperature === 'number' ? args.temperature : 0.7;

  const messages: Array<{ role: string; content: string }> = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: prompt });

  // Same routing / logging path as a direct OpenAI-compatible call, called
  // in-process. The 2 min timeout is long enough for big models, short enough
  // that an MCP client gets a clear failure on a stuck backend instead of a hang.
  const res = await chatCompletion(
    { model, messages, max_tokens, temperature, stream: false },
    { timeoutMs: 120_000 },
  );
  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    throw new Error(`gateway returned ${res.status}: ${errBody.slice(0, 200)}`);
  }
  const data = await res.json() as { choices?: Array<{ message?: { content?: string } }> };
  return data.choices?.[0]?.message?.content ?? '';
}

async function runEmbeddingsTool(args: Record<string, unknown>): Promise<unknown> {
  const model = typeof args.model === 'string' ? args.model : null;
  const input = args.input;
  if (!model || (typeof input !== 'string' && !Array.isArray(input))) {
    throw new Error('embeddings requires {model, input} where input is a string or string[]');
  }
  if (Array.isArray(input)) {
    if (input.length === 0 || input.length > 32) throw new Error('input must contain 1–32 strings');
    if (!input.every(x => typeof x === 'string')) throw new Error('input array must contain only strings');
  }
  const res = await embeddings({ model, input }, { timeoutMs: 60_000 });
  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    throw new Error(`gateway returned ${res.status}: ${errBody.slice(0, 200)}`);
  }
  const data = await res.json() as { data?: Array<{ embedding?: number[] }> };
  const vectors = (data.data ?? []).map(d => d.embedding ?? []);
  return {
    model,
    count: vectors.length,
    dimensions: vectors[0]?.length ?? 0,
    embeddings: vectors,
  };
}

// The Overview page as one JSON blob. Reuses the /api/machines listing
// (lib/machineStatus.ts) so the live/lagging/silent/down lag math gets no
// fourth copy (it already lives there, in state/stream, and in the evaluator;
// a fourth copy here would be the one that drifts).
function runFleetStatusTool(baseUrl: string): unknown {
  const db = getDb();
  const machines = listMachineStatuses(db);

  const noteRows = db.prepare('SELECT id, notes FROM machines WHERE notes IS NOT NULL AND notes != \'\'').all() as Array<{ id: string; notes: string }>;
  const notesById = new Map(noteRows.map(r => [r.id, r.notes]));

  const now = Date.now();
  const fmtUptime = (bootAt?: string): string | null => {
    if (!bootAt) return null;
    const min = Math.floor((now - new Date(bootAt).getTime()) / 60_000);
    if (!Number.isFinite(min) || min < 0) return null;
    if (min < 60) return `${min}m`;
    if (min < 48 * 60) return `${Math.floor(min / 60)}h`;
    return `${Math.floor(min / (24 * 60))}d`;
  };
  const pct = (used: number | null | undefined, total: number | null | undefined): string | null =>
    used != null && total ? `${used.toFixed(0)}/${total.toFixed(0)} GB (${Math.round((used / total) * 100)}%)` : null;

  const alerts = readActiveAlerts(db).map(a => ({
    severity: a.severity,
    machine: a.machineName,
    kind: a.ruleKind,
    message: a.message,
    firedAt: a.firedAt,
  }));

  return {
    machines: machines.map(m => ({
      name: m.name,
      status: m.status === 'online' ? m.subStatus : `offline (${m.subStatus})`,
      uptime: fmtUptime(m.bootAt),
      cpuPercent: m.latestMetrics ? Math.round(m.latestMetrics.cpuPercent) : null,
      gpuPercent: m.latestMetrics?.gpuPercent != null ? Math.round(m.latestMetrics.gpuPercent) : null,
      ram: pct(m.latestMetrics?.ramUsedGb, m.latestMetrics?.ramTotalGb),
      disk: pct(m.latestMetrics?.diskUsedGb, m.latestMetrics?.diskTotalGb),
      backends: m.backends.map(b => b.type),
      modelCount: m.modelCount,
      notes: notesById.get(m.id) ?? null,
    })),
    litellmGateways: listGateways().map(g => {
      const s = getAllGatewayStatuses()[g.id];
      return {
        name: g.name,
        site: g.site,
        baseUrl: `${g.baseUrl}/v1`,
        reachable: s?.reachable ?? null,
        ready: s?.ready ?? null,
        aliases: s?.aliasCount ?? null,
        healthyDeployments: s?.healthyCount ?? null,
        unhealthyDeployments: s?.unhealthyCount ?? null,
        unhealthyAliases: s ? [...new Set(s.deployments.filter(d => d.health === 'unhealthy').map(d => d.alias))] : [],
        error: s?.error ?? null,
      };
    }),
    activeAlerts: alerts,
    dashboard: baseUrl,
  };
}

// Modality hints → model-name patterns. Deliberately dumb: names in this fleet
// are descriptive enough (…-VL-, -embed-, -Coder-) that regex beats anything
// fancier, and an empty match falls back to the full ranking rather than
// pretending the fleet has no models.
const MODALITY_FILTERS: Array<{ hintRe: RegExp; nameRe: RegExp; label: string }> = [
  { hintRe: /vision|image|photo|ocr|multimodal|\bvl\b/i, nameRe: /vl|vision|llava|minicpm-v|internvl|pixtral/i, label: 'vision' },
  { hintRe: /cod(?:e|ing|er)|program/i, nameRe: /coder|codestral|starcoder|codellama/i, label: 'coding' },
];

function recommendModels(hint: string | undefined, baseUrl: string): unknown {
  const db = getDb();
  const running = listRunningModels(db, baseUrl);
  if (running.length === 0) return { candidates: [], note: 'No models are currently running on any fleet host.' };

  let candidates = running;
  let filterNote: string | null = null;
  if (hint && /embed/i.test(hint)) {
    // Embedding detection uses the real classifier (lib/modelKind.ts):
    // observed /v1/embeddings traffic first, name heuristic second.
    const matched = running.filter(m => isEmbeddingModel(m.name));
    if (matched.length > 0) {
      candidates = matched;
      filterNote = 'filtered to embedding models';
    } else {
      filterNote = 'no running model looks like an embedding model — showing the full ranking instead';
    }
  } else {
    if (hint) {
      const filter = MODALITY_FILTERS.find(f => f.hintRe.test(hint));
      if (filter) {
        const matched = running.filter(m => filter.nameRe.test(m.name));
        if (matched.length > 0) {
          candidates = matched;
          filterNote = `filtered to ${filter.label} models`;
        } else {
          filterNote = `no running model matches "${filter.label}" — showing the full ranking instead`;
        }
      }
    }
    // Chat-speed ranking: embedding models don't belong in it (they can't be
    // chat-benchmarked and would pollute the tail as perpetual tokPerS: null).
    const before = candidates.length;
    candidates = candidates.filter(m => !isEmbeddingModel(m.name));
    const dropped = before - candidates.length;
    if (dropped > 0) {
      filterNote = [filterNote, `${dropped} embedding model${dropped === 1 ? '' : 's'} excluded — pass hint "embeddings" to see them`]
        .filter(Boolean).join('; ');
    }
  }

  // Latest successful benchmark per (model, machine, port). The table is small
  // (7-day-scale, indexed on ts DESC) so first-wins over a sorted scan is fine.
  const benchRows = db.prepare(
    'SELECT model, machine_id, port, tok_per_s, ttft_ms, ts FROM benchmarks WHERE ok = 1 ORDER BY ts DESC',
  ).all() as Array<{ model: string; machine_id: string | null; port: number | null; tok_per_s: number | null; ttft_ms: number | null; ts: string }>;
  const benchByKey = new Map<string, typeof benchRows[number]>();
  for (const b of benchRows) {
    const key = `${b.model}|${b.machine_id}|${b.port}`;
    if (!benchByKey.has(key)) benchByKey.set(key, b);
  }

  const latestMetricStmt = db.prepare(
    'SELECT cpu_percent, ram_used_gb, ram_total_gb FROM metrics WHERE machine_id = ? ORDER BY timestamp DESC LIMIT 1',
  );
  const loadByMachine = new Map<string, { cpuPercent: number; ramPercent: number | null }>();
  for (const id of Array.from(new Set(candidates.map(c => c.machineId)))) {
    const row = latestMetricStmt.get(id) as { cpu_percent: number; ram_used_gb: number; ram_total_gb: number } | undefined;
    if (row) {
      loadByMachine.set(id, {
        cpuPercent: Math.round(row.cpu_percent),
        ramPercent: row.ram_total_gb > 0 ? Math.round((row.ram_used_gb / row.ram_total_gb) * 100) : null,
      });
    }
  }

  const ranked = candidates.map(c => {
    const bench = benchByKey.get(`${c.name}|${c.machineId}|${c.port}`);
    const load = loadByMachine.get(c.machineId) ?? null;
    const busy = load != null && (load.cpuPercent > 85 || (load.ramPercent ?? 0) > 92);
    return {
      model: c.name,
      machine: c.machine,
      backend: c.backend,
      endpoint: c.endpoint,
      tokPerS: bench?.tok_per_s ?? null,
      ttftMs: bench?.ttft_ms ?? null,
      benchmarkedAt: bench?.ts ?? null,
      machineLoad: load,
      note: busy ? 'host under heavy load right now — expect degraded speed' : undefined,
    };
  }).sort((a, b) => {
    // Benchmarked before unbenchmarked; then fastest generation; then lowest TTFT.
    if ((a.tokPerS == null) !== (b.tokPerS == null)) return a.tokPerS == null ? 1 : -1;
    if (a.tokPerS != null && b.tokPerS != null && a.tokPerS !== b.tokPerS) return b.tokPerS - a.tokPerS;
    return (a.ttftMs ?? Infinity) - (b.ttftMs ?? Infinity);
  });

  return {
    hint: hint ?? null,
    ...(filterNote ? { filterNote } : {}),
    candidates: ranked,
    note: `tokPerS/ttftMs come from the dashboard benchmark runner (fixed prompt, 256 max_tokens). null means never benchmarked — run one from the Models page. Call the model through the gateway, ${baseUrl}/v1 (or the chat tool), with its name: it routes to the host serving it and logs the call. endpoint is the host's own port, reachable only on the fleet's LAN or VPN; models on tunnelled hosts list the gateway there.`,
  };
}

function rpcResult(id: number | string | null | undefined, result: unknown) {
  return NextResponse.json({ jsonrpc: '2.0', id: id ?? null, result });
}
function rpcError(id: number | string | null | undefined, code: number, message: string) {
  return NextResponse.json({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
}

export async function POST(req: NextRequest) {
  let payload: JsonRpcRequest;
  try { payload = await req.json(); }
  catch { return rpcError(null, -32700, 'Parse error'); }
  if (payload?.jsonrpc !== '2.0' || typeof payload.method !== 'string') {
    return rpcError(payload?.id ?? null, -32600, 'Invalid Request');
  }

  const { method, params, id } = payload;

  // Notifications: methods starting with "notifications/" don't get responses.
  // We still validate that the client respects the contract.
  if (method.startsWith('notifications/')) {
    return new NextResponse(null, { status: 204 });
  }

  try {
    switch (method) {
      case 'initialize':
        return rpcResult(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: serverInfo(),
        });

      case 'tools/list':
        return rpcResult(id, { tools: buildTools(getBrand().mcpName) });

      case 'tools/call': {
        const full = typeof params?.name === 'string' ? params.name : '';
        const prefix = `${getBrand().mcpName}.`;
        // Anything without the prefix falls through to "Unknown tool".
        const name = full.startsWith(prefix) ? full.slice(prefix.length) : '';
        const args = (params?.arguments as Record<string, unknown>) ?? {};
        switch (name) {
          case 'list_models': {
            const models = listRunningModels(getDb(), clientOrigin(req.headers.get('host'), req.nextUrl.origin));
            return rpcResult(id, {
              content: [{ type: 'text', text: JSON.stringify(models, null, 2) }],
            });
          }
          case 'chat': {
            const text = await runChatTool(args);
            return rpcResult(id, {
              content: [{ type: 'text', text }],
            });
          }
          case 'embeddings': {
            const result = await runEmbeddingsTool(args);
            return rpcResult(id, {
              content: [{ type: 'text', text: JSON.stringify(result) }],
            });
          }
          case 'fleet_status': {
            const result = runFleetStatusTool(clientOrigin(req.headers.get('host'), req.nextUrl.origin));
            return rpcResult(id, {
              content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            });
          }
          case 'recommend_model': {
            const hint = typeof args.hint === 'string' ? args.hint : undefined;
            const result = recommendModels(hint, clientOrigin(req.headers.get('host'), req.nextUrl.origin));
            return rpcResult(id, {
              content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            });
          }
          default:
            return rpcError(id, -32601, `Unknown tool: ${full}`);
        }
      }

      default:
        return rpcError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    return rpcError(id, -32000, err instanceof Error ? err.message : 'internal error');
  }
}

// GET for a quick "is the MCP server up" check; not part of the MCP protocol
// but handy when wiring up a client. Returns the server info + tool list.
// The snippet's URL is built from the origin the client dialled.
export async function GET(req: NextRequest) {
  return NextResponse.json({
    server: serverInfo(),
    protocolVersion: PROTOCOL_VERSION,
    tools: buildTools(getBrand().mcpName).map(t => ({ name: t.name, description: t.description })),
    note: 'POST JSON-RPC 2.0 requests here per the MCP spec, with the header "Authorization: Bearer <API_KEY>". See /docs#mcp for examples.',
    claudeCode: `claude mcp add --transport http ${getBrand().mcpName} ${clientOrigin(req.headers.get('host'), req.nextUrl.origin)}/api/mcp --header "Authorization: Bearer <API_KEY>"`,
  });
}
