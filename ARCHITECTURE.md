# Architecture

## Packages

| Package | Role |
| --- | --- |
| `packages/agent` | Express service on each monitored machine. Collects metrics, detects model servers, lists services, runs a few actions, detects incidents. |
| `packages/dashboard` | Next.js 14 (App Router) app with SQLite through better-sqlite3. UI, REST API, gateway, MCP server, alerts. Started by a front server (`server.mjs`) in the same process. |
| `packages/shared` | Zod schemas and TypeScript types used by both sides: metrics, model instances, incidents, fix requests. |
| `packages/demo` | `pnpm demo`: starts the built dashboard with a throwaway database and four simulated agents (up to 40 with `--machines N`). |

## Data flow

```
 machine (agent)                                  dashboard host
 ---------------                                  --------------
 collectors: CPU, RAM, GPU,                       front server (server.mjs)
 processes, services, model                         |  checks body size and budget
 servers, disk scan                                 v
        |                                         Next.js middleware (auth)
        | POST /api/agents/register                 |
        | POST /api/agents/metrics  (every 5 s)     +--> /api/agents/*  ---> SQLite
        |    header X-Agent-Token  ---------------> |                        (machines, metrics,
        |                                           |                         models, events, ...)
        |                                           +--> /api/*, pages  <--- browser (session cookie)
        |                                           |        ^
        |   agentFetch(machineId, path)             |        | SSE: /api/state/stream, /api/alerts/stream
        | <-----------------------------------------+--------+
        |    header X-Agent-Token                   |
        |    /api/services, /api/docker/*,          +--> /v1/*  ---> model router ---> agentFetch
        |    /api/actions, /api/incidents/fix,      |    (API key)                     /v1/proxy/<port>/...
        |    /v1/proxy/<port>/...                   +--> /api/mcp (API key)
        v                                           +--> alert evaluator (every 10 s) ---> webhook
 model servers (Ollama, vLLM, ...)
```

Metrics flow in one direction and control flows in the other:

1. **Agent to dashboard.** The agent registers itself, then pushes a snapshot every 5 seconds (`PUSH_INTERVAL`). The push carries metrics, detected model instances, the disk scan and any open incidents. The dashboard stores the latest state and appends to the metrics history.
2. **Dashboard to agent.** All calls from the dashboard to an agent go through one function, `agentFetch` in `packages/dashboard/src/lib/agents.ts`. It looks up the machine's address (the VPN address if the agent registered one), adds the per-machine token header and rejects paths that could redirect the call to another host. Callers set their own timeouts. Service lists, Docker data, logs, actions, incident fixes and gateway proxying use it.
3. **Gateway.** `/v1/chat/completions`, `/v1/embeddings` and `/v1/models` resolve a model name (or an alias) to an online instance, then call the agent's `/v1/proxy/<port>/...` route through `agentFetch`. Streaming bodies pass through unchanged. Each request is logged in `gateway_requests`.
4. **SSE.** `/api/state/stream` sends fleet state to open browser tabs. Several tabs share one upstream fan-out, so the number of tabs does not multiply calls to agents. `/api/alerts/stream` pushes alert changes.

## Front server

Next 14 copies the whole body of every non-GET request into memory inside its middleware sandbox, before any route code runs. A limit inside a route comes too late to bound memory. `packages/dashboard/server.mjs` is a small `node:http` server that runs in front of Next's request handler in the same process. It decides from the request head alone, using the policy in `bodyCaps.mjs`:

- no `Content-Length` on a request with a body: `411`;
- `Content-Length` over the route cap (8 MB for `/api/agents/metrics`, 25 MB for `/v1/`, 1 MB otherwise): `413`;
- a body that would take the bodies in flight past 64 MB: `503`;
- a body queued behind another response on the same connection (pipelining): `503`.

In each case it closes the socket without reading the body. Everything else goes to Next untouched, and responses, including SSE, stream back. The server also closes connections whose client stopped reading, and sets request and header timeouts. It reaches into Next 14.2.35 internals, so it refuses to start on any other Next version.

## Database

SQLite through better-sqlite3, in WAL mode, at `DB_PATH`. The schema is created in `packages/dashboard/src/lib/db.ts` with `CREATE TABLE IF NOT EXISTS`, and changes to existing tables are additive `ALTER TABLE ... ADD COLUMN` migrations guarded by a column check, so an older database upgrades in place. Files are created with mode `0600`.

Main tables: `machines`, `metrics`, `backends`, `models`, `model_instances`, `events`, `alert_rules`, `alert_state`, `alert_config`, `blocked_machines`, `gateway_requests`, `expected_endpoints`, `model_aliases`, `benchmarks`, `litellm_gateways`, `incidents`, `incident_runs`. Cleanup jobs keep metrics for 7 days, events for 30 days, resolved incidents for 30 days and incident runs for 90 days.

## Detection pipeline

On each agent:

1. **Collect.** `systeminformation` gives CPU, memory, disks and processes. NVIDIA GPUs come from `nvidia-smi`; Macs report unified memory.
2. **Detect model servers.** The detector probes listening ports for known API shapes (Ollama, vLLM, llama.cpp, LM Studio, llama-swap, MLX, TGI, generic OpenAI-compatible) and lists their models. Failed probes back off so dead ports are not hammered. `probeExcludePorts` in the agent config skips ports.
3. **Scan disk.** A scan of the model directories lists model files that are not currently served.
4. **Push.** The result is sent to the dashboard with the next snapshot.

On the dashboard, the alert evaluator runs every 10 seconds. For each machine and rule it computes whether the rule is triggered, tracks how long it has held for rules with a sustain time, diffs against stored state, writes events, posts to the webhook and publishes over SSE.

## Incident pipeline

1. **Observe.** The agent reads service state from launchd, systemd user units and pm2, and the tail of their logs.
2. **Detect.** `incidents/detect.ts` turns observations into incidents for four playbooks: crash loop (at least 5 restarts), dead but enabled, port taken (a bind error plus the owner of the port), and a stale pm2 session on macOS. Each incident carries evidence and the fixes that apply.
3. **Report.** Open incidents ride along with the metrics push. The dashboard upserts them into `incidents`, resolves them after they have been missing for 90 seconds (so an agent restart does not cause a resolve-and-refire pair), and raises an `incident` alert for critical ones.
4. **Fix.** A person picks a fix in the UI. The dashboard sends it to the agent with `agentFetch`. The agent builds a recipe, runs a pre-check, runs the steps one at a time (one fix at a time per agent) and verifies the result. Fixes are off by default (observe mode); enable playbooks with `incidentFixes` in the agent config or `INCIDENT_FIXES` in its environment. Step output is stored in `incident_runs`.

## Auth placement

- **Dashboard middleware** (`src/middleware.ts`) is default-deny. Only `/login`, `/api/auth/login`, `/api/health`, `/favicon.ico` and `/brand/*` are open. The agent ingest routes pass the middleware and check the agent token in the route. `/v1/*` and `/api/mcp` accept the API key (or a session). Everything else needs the session cookie. Cookie-authenticated writes also need a matching `Origin`.
- **Agent** (`src/auth.ts`) leaves only `GET /api/health` open. Everything else needs `X-Agent-Token`, checked before any body is parsed.
- **Tokens.** An agent token is `base64url(HMAC-SHA256(FLEET_SECRET, "agent:" + machineId))`. The dashboard derives it on demand and nothing is stored, so there is no token table to leak. Blocking a machine (`blocked_machines`) revokes it.

[SECURITY.md](SECURITY.md) covers the threat model and the limits.
