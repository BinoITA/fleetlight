import Database from 'better-sqlite3';
import { chmodSync, closeSync, openSync } from 'fs';
import path from 'path';
import { scheduleAlertEvaluator } from './alerts/evaluator';
import { scheduleLitellmProbe } from './litellm/probe';
import { cleanupOldIncidents } from './incidents/store';

const DB_PATH = process.env.DB_PATH || path.join(process.cwd(), 'fleetlight.db');

let db: Database.Database | null = null;

// The database holds LiteLLM keys, the alert webhook URL and the audit log,
// so it is readable by the dashboard's user only (0600). Creating the file
// with that mode before SQLite opens it also covers the -wal and -shm side
// files, which SQLite creates with the main file's permissions. The chmod
// pass fixes files that already existed with looser modes. Best effort: a
// filesystem without Unix modes just ignores it.
function restrictDbFiles(file: string): void {
  for (const f of [file, `${file}-wal`, `${file}-shm`]) {
    try { chmodSync(f, 0o600); } catch { /* missing side file, or no chmod here */ }
  }
}

export function openDatabase(file: string): Database.Database {
  try { closeSync(openSync(file, 'a', 0o600)); } catch { /* better-sqlite3 reports real errors */ }
  const conn = new Database(file);
  conn.pragma('journal_mode = WAL');
  conn.pragma('foreign_keys = ON');
  initSchema(conn);
  restrictDbFiles(file);
  return conn;
}

export function getDb(): Database.Database {
  if (!db) {
    db = openDatabase(DB_PATH);
    scheduleMaintenance();
    scheduleAlertEvaluator();
    scheduleLitellmProbe();
  }
  return db;
}

// Run cleanup once on boot, then on two cadences:
//   - Every 24h:  metrics retention (7 days), events retention (30 days). Big tables, slow churn.
//   - Every 60s:  stale models (>120s without a fresh push). Snappier UX but smooths over
//                 transient probe failures that previously caused per-push flapping.
let maintenanceScheduled = false;
// Named so runIsolated can log which step failed.
function cleanupIncidents(): void { if (db) cleanupOldIncidents(db); }
function scheduleMaintenance(): void {
  if (maintenanceScheduled) return;
  maintenanceScheduled = true;
  // Defer initial cleanup to the next event-loop tick so the first HTTP request
  // after a dashboard restart returns without blocking on a multi-table DELETE.
  // The metrics table can be large after a few days; running it inline here used
  // to add hundreds of ms to the very first response.
  const runIsolated = (steps: Array<() => void>, label: string) => {
    for (const step of steps) {
      try { step(); }
      catch (err) { console.error(`[db] ${label} step '${step.name}' failed:`, err instanceof Error ? err.message : err); }
    }
  };
  setImmediate(() => runIsolated(
    [cleanupOldMetrics, cleanupOldEvents, cleanupStaleModels, cleanupStaleBackends, cleanupStaleInstances, cleanupOldGatewayRequests, cleanupIncidents],
    'initial cleanup',
  ));
  setInterval(() => runIsolated(
    [cleanupOldMetrics, cleanupOldEvents, cleanupOldGatewayRequests, cleanupIncidents],
    'daily cleanup',
  ), 24 * 60 * 60 * 1000).unref();
  setInterval(() => runIsolated(
    [cleanupStaleModels, cleanupStaleBackends, cleanupStaleInstances],
    'stale-row cleanup',
  ), 60 * 1000).unref();
}

// Additive migrations run from initSchema, and initSchema runs once per DB
// connection — but `next build` spawns several prerender workers that open
// the database CONCURRENTLY. Two workers can both see a column as missing
// (PRAGMA) and both issue the ALTER; the loser throws "duplicate column
// name" and fails the build. SQLite has
// no ADD COLUMN IF NOT EXISTS, so tolerate exactly that error here.
function safeAddColumn(db: Database.Database, alterSql: string): void {
  try {
    db.exec(alterSql);
  } catch (err) {
    if (!(err instanceof Error) || !/duplicate column name/i.test(err.message)) throw err;
  }
}

// Exported for the fresh-database regression test (lib/__tests__/dbSchema.test.ts);
// production code must go through getDb().
export function initSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS machines (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      ip TEXT NOT NULL,
      port INTEGER DEFAULT 3001,
      user TEXT,
      specs TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS metrics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      machine_id TEXT NOT NULL REFERENCES machines(id),
      cpu_percent REAL,
      gpu_percent REAL,
      ram_used_gb REAL,
      ram_total_gb REAL,
      disk_used_gb REAL,
      disk_total_gb REAL,
      gpu_temp_c REAL,
      cpu_temp_c REAL,
      net_in_bytes INTEGER,
      net_out_bytes INTEGER,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS backends (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      machine_id TEXT NOT NULL REFERENCES machines(id),
      type TEXT NOT NULL,
      port INTEGER,
      status TEXT DEFAULT 'detected',
      last_seen DATETIME
    );

    CREATE TABLE IF NOT EXISTS models (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      machine_id TEXT NOT NULL REFERENCES machines(id),
      backend_id INTEGER REFERENCES backends(id),
      name TEXT NOT NULL,
      display_name TEXT,
      type TEXT DEFAULT 'text',
      size TEXT,
      quantization TEXT,
      status TEXT DEFAULT 'available',
      source TEXT,
      file_size_bytes INTEGER,
      path TEXT,
      mmproj_path TEXT,
      last_seen DATETIME
    );

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      target TEXT,
      machine_id TEXT,
      ok INTEGER NOT NULL DEFAULT 1,
      payload TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS alert_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      threshold REAL,
      comparison TEXT,
      sustained_seconds INTEGER NOT NULL DEFAULT 30,
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS alert_state (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rule_id INTEGER NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
      -- machine_id is NOT NULL because SQLite treats NULLs as distinct in UNIQUE
      -- constraints; a nullable column here would let a future "global" rule kind
      -- accumulate one duplicate row per evaluator tick. All current rule kinds
      -- already emit a per-machine candidate, so this is effectively a forcing
      -- function for that invariant.
      machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
      context TEXT,
      fired_at DATETIME,
      candidate_since DATETIME,
      UNIQUE(rule_id, machine_id, context)
    );

    CREATE TABLE IF NOT EXISTS alert_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      webhook_url TEXT,
      webhook_resolve_enabled INTEGER NOT NULL DEFAULT 1,
      panel_show_resolved_seconds INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_metrics_timestamp ON metrics(timestamp);
    CREATE INDEX IF NOT EXISTS idx_metrics_machine ON metrics(machine_id, timestamp);
    CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_events_machine ON events(machine_id, created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_backends_machine_type ON backends(machine_id, type);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_models_machine_name ON models(machine_id, name);
    CREATE INDEX IF NOT EXISTS idx_alert_state_rule ON alert_state(rule_id, machine_id);
  `);

  // Seed default alert rules if the table is empty.
  const ruleCount = (db.prepare('SELECT COUNT(*) as n FROM alert_rules').get() as { n: number }).n;
  if (ruleCount === 0) {
    const seed = db.prepare(`
      INSERT INTO alert_rules (kind, threshold, comparison, sustained_seconds, enabled)
      VALUES (?, ?, ?, ?, 1)
    `);
    seed.run('machine_offline', null, null, 0);
    seed.run('cpu', 95, 'gte', 60);
    seed.run('gpu', 95, 'gte', 60);
    seed.run('gpu_temp', 85, 'gte', 30);
    seed.run('ram', 95, 'gte', 60);
    seed.run('disk', 90, 'gte', 0);
  }

  // Ensure single-row config exists.
  db.prepare(`
    INSERT OR IGNORE INTO alert_config (id, webhook_url, webhook_resolve_enabled, panel_show_resolved_seconds)
    VALUES (1, NULL, 1, 0)
  `).run();

  // One-time cleanup of obsolete Dark Farm tables (no-op on fresh DBs).
  db.exec(`DROP INDEX IF EXISTS idx_farm_iter_run`);
  db.exec(`DROP INDEX IF EXISTS idx_farm_runs_created`);
  db.exec(`DROP TABLE IF EXISTS farm_iterations`);
  db.exec(`DROP TABLE IF EXISTS farm_runs`);

  // Additive migrations — safe on pre-existing DBs.
  const modelCols = db.prepare("PRAGMA table_info(models)").all() as { name: string }[];
  const modelColNames = new Set(modelCols.map(c => c.name));
  if (!modelColNames.has('path')) safeAddColumn(db, 'ALTER TABLE models ADD COLUMN path TEXT');
  if (!modelColNames.has('mmproj_path')) safeAddColumn(db, 'ALTER TABLE models ADD COLUMN mmproj_path TEXT');

  const machineCols = db.prepare("PRAGMA table_info(machines)").all() as { name: string }[];
  const machineColNames = new Set(machineCols.map(c => c.name));
  if (!machineColNames.has('last_heartbeat_at')) safeAddColumn(db, 'ALTER TABLE machines ADD COLUMN last_heartbeat_at DATETIME');
  // code_mtime: the agent's src mtime, reported at registration — the truthful
  // "which code is this agent running" signal (AGENT_VERSION lies on launchd
  // hosts where the plist pins it). Drives the Machines page drift chip.
  if (!machineColNames.has('code_mtime')) safeAddColumn(db, 'ALTER TABLE machines ADD COLUMN code_mtime TEXT');
  // Separate from `ip` (which is whatever the agent advertised as reachable) so the
  // dashboard can keep using management IP for control-plane fetches while showing
  // the VPN IP for human use (SSH, port-forwards, etc).
  if (!machineColNames.has('vpn_ip')) safeAddColumn(db, 'ALTER TABLE machines ADD COLUMN vpn_ip TEXT');
  // Host boot time (agent-reported at registration). Drives the uptime cell
  // + "rebooted recently" chip; an unplanned reboot is worth surfacing.
  if (!machineColNames.has('boot_at')) safeAddColumn(db, 'ALTER TABLE machines ADD COLUMN boot_at TEXT');

  // GPU memory: NVIDIA hosts report VRAM used/total; NULL elsewhere
  // (Apple Silicon and other unified-memory hosts, GPU-less hosts, pre-VRAM agents).
  const metricCols = new Set((db.prepare("PRAGMA table_info(metrics)").all() as { name: string }[]).map(c => c.name));
  if (!metricCols.has('gpu_mem_used_gb')) safeAddColumn(db, 'ALTER TABLE metrics ADD COLUMN gpu_mem_used_gb REAL');
  if (!metricCols.has('gpu_mem_total_gb')) safeAddColumn(db, 'ALTER TABLE metrics ADD COLUMN gpu_mem_total_gb REAL');

  // Hot-path indexes. Every machines list query reads latest metric per machine,
  // backends per machine, model count per machine. Without these the metrics
  // table (the biggest one — 5s push × N machines × 7 days) gets seqscanned on
  // every dashboard refresh.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_metrics_machine_time ON metrics(machine_id, timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_models_machine ON models(machine_id);
    CREATE INDEX IF NOT EXISTS idx_backends_machine ON backends(machine_id);
  `);

  // Persistent block list. Survives `DELETE FROM machines` — that's the whole point.
  // When a machineId or hostname lands here, the registration endpoint returns 403
  // and the row never reappears, even after the agent restarts with the same env.
  db.exec(`
    CREATE TABLE IF NOT EXISTS blocked_machines (
      machine_id TEXT PRIMARY KEY,
      hostname TEXT,
      reason TEXT,
      blocked_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_blocked_machines_hostname ON blocked_machines(hostname);
  `);

  // Running inference endpoints. One row per (machine_id, port) — see ModelInstance
  // in @fleetlight/shared. Unlike the `models` table which dedupes by name, this
  // table preserves multiple endpoints serving the same model on different ports.
  // model_names + loaded_model_names are JSON-encoded arrays (ollama serves many
  // from one process; llama.cpp/vllm serve one).
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_instances (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
      port INTEGER NOT NULL,
      backend TEXT NOT NULL,
      pid INTEGER,
      endpoint TEXT NOT NULL,
      model_names TEXT NOT NULL,
      loaded_model_names TEXT,
      context_length INTEGER,
      ram_mb INTEGER,
      gpu_mb INTEGER,
      started_at DATETIME,
      detection_method TEXT,
      cmdline TEXT,
      first_seen DATETIME NOT NULL,
      last_seen DATETIME NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_model_instances_machine_port
      ON model_instances(machine_id, port);
    CREATE INDEX IF NOT EXISTS idx_model_instances_last_seen
      ON model_instances(last_seen);
  `);

  // gone_at: when the endpoint first dropped out of an agent push. Drives the
  // model_instance_stopped event log AND lets the UI filter to live-only rows
  // without waiting 120s for the cleanup sweep to delete them.
  const instanceCols = db.prepare("PRAGMA table_info(model_instances)").all() as { name: string }[];
  const instanceColNames = new Set(instanceCols.map(c => c.name));
  if (!instanceColNames.has('gone_at')) {
    safeAddColumn(db, 'ALTER TABLE model_instances ADD COLUMN gone_at DATETIME');
    db.exec('CREATE INDEX IF NOT EXISTS idx_model_instances_gone_at ON model_instances(gone_at)');
  }
  // supervisor: who keeps the process alive (pm2/systemd/launchd/screen/…),
  // classified by the agent from the parent chain. NULL from older agents.
  if (!instanceColNames.has('supervisor')) {
    safeAddColumn(db, 'ALTER TABLE model_instances ADD COLUMN supervisor TEXT');
  }

  // One row per /v1/* gateway request. Written best-effort from the gateway
  // route on response completion. Powers the API Gateway section on /analytics.
  //   status     — final HTTP status code returned to the caller
  //   ttfb_ms    — time from request to upstream-response-headers received
  //   duration_ms — time from request to body fully drained (or client close)
  //   bytes_out  — bytes streamed back to caller (rough proxy for response size)
  //   machine_id — resolved by modelRouter; NULL on 404 (model not found)
  // No request body or message content is stored — only routing + timing.
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts DATETIME NOT NULL,
      model TEXT NOT NULL,
      machine_id TEXT,
      backend TEXT,
      port INTEGER,
      streaming INTEGER NOT NULL DEFAULT 0,
      status INTEGER NOT NULL,
      ttfb_ms INTEGER,
      duration_ms INTEGER NOT NULL,
      bytes_out INTEGER,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_gateway_requests_ts ON gateway_requests(ts DESC);
    CREATE INDEX IF NOT EXISTS idx_gateway_requests_model_ts ON gateway_requests(model, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_gateway_requests_machine_ts ON gateway_requests(machine_id, ts DESC);
  `);

  // Which gateway surface served the request: 'chat' | 'embeddings'. Written by
  // the two /v1 routes; pre-migration rows stay NULL (unknown). This is the
  // observed-evidence half of lib/modelKind.ts's embedding-model detection.
  // Must stay BELOW the CREATE TABLE above: an ALTER on a not-yet-created table
  // throws "no such table" and aborted initSchema on every fresh DB (it bit a
  // fresh install once). Covered by lib/__tests__/dbSchema.test.ts.
  const gwCols = db.prepare('PRAGMA table_info(gateway_requests)').all() as { name: string }[];
  if (!gwCols.some(c => c.name === 'kind')) safeAddColumn(db, 'ALTER TABLE gateway_requests ADD COLUMN kind TEXT');

  // Desired state: endpoints that SHOULD be serving on a machine. The alert
  // evaluator fires `endpoint_missing` when an enabled expected endpoint has
  // no live model_instances row while the machine itself is online — catching
  // the "server silently didn't come back after a reboot" class.
  db.exec(`
    CREATE TABLE IF NOT EXISTS expected_endpoints (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
      port INTEGER NOT NULL,
      label TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(machine_id, port)
    );
  `);
  // Seed the endpoint_missing rule on DBs that predate it (the empty-table
  // seed above only runs on fresh DBs). 120s sustain rides out agent restarts
  // and the detection cache without flapping.
  const hasEndpointRule = db.prepare("SELECT 1 FROM alert_rules WHERE kind = 'endpoint_missing'").get();
  if (!hasEndpointRule) {
    db.prepare(
      "INSERT INTO alert_rules (kind, threshold, comparison, sustained_seconds, enabled) VALUES ('endpoint_missing', NULL, NULL, 120, 1)"
    ).run();
  }

  // Stable gateway aliases: clients configure `model: "default-chat"` once and the
  // operator re-points the alias when the underlying model changes. Exactly one
  // level of indirection — an alias's target must be a concrete model name,
  // never another alias (enforced at the API layer, not here).
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_aliases (
      alias TEXT PRIMARY KEY,
      target_model TEXT NOT NULL,
      note TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Operator-facing free text shown on the machine detail page ("the shared
  // embeddings server lives on :8080 — don't crowd it out"). Not used by any logic.
  if (!machineColNames.has('notes')) safeAddColumn(db, 'ALTER TABLE machines ADD COLUMN notes TEXT');

  // One row per benchmark run (POST /api/benchmarks). Kept indefinitely — rows
  // are tiny and the whole point is comparing the same model across machines,
  // backends, and time. `model` is the concrete (alias-resolved) name.
  //   ttft_ms   — request start → first content token
  //   tok_per_s — completion tokens / generation time (first token → done)
  db.exec(`
    CREATE TABLE IF NOT EXISTS benchmarks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts DATETIME NOT NULL,
      model TEXT NOT NULL,
      machine_id TEXT,
      backend TEXT,
      port INTEGER,
      ok INTEGER NOT NULL DEFAULT 1,
      ttft_ms INTEGER,
      tokens_out INTEGER,
      duration_ms INTEGER,
      tok_per_s REAL,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_benchmarks_model_ts ON benchmarks(model, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_benchmarks_ts ON benchmarks(ts DESC);
  `);

  // Seed the litellm_gateway rule (fires when a registered gateway is
  // unreachable / not ready / has unhealthy deployments). 120s sustain so one
  // failed 60s probe never pages; same shape as the endpoint_missing seed.
  if (!db.prepare("SELECT 1 FROM alert_rules WHERE kind = 'litellm_gateway'").get()) {
    db.prepare(
      "INSERT INTO alert_rules (kind, threshold, comparison, sustained_seconds, enabled) VALUES ('litellm_gateway', NULL, NULL, 120, 1)"
    ).run();
  }

  // LiteLLM gateways: the fleet's routers (for example one per site, each on
  // :4000). The dashboard keeps a key per gateway so lib/litellm/probe.ts can
  // read /model/info + /health and map every alias to the fleet host +
  // inference instance that serves it. api_key never leaves
  // the server (list routes strip it to hasKey).
  db.exec(`
    CREATE TABLE IF NOT EXISTS litellm_gateways (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      base_url TEXT NOT NULL UNIQUE,
      api_key TEXT,
      site TEXT NOT NULL DEFAULT '',
      machine_id TEXT REFERENCES machines(id) ON DELETE SET NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Incident playbooks. Agents push what they detect; zombie
  // incidents come from the LiteLLM probe (source 'dashboard'). One open row
  // per (machine, key); resolved rows stay 30 days for the page's history.
  db.exec(`
    CREATE TABLE IF NOT EXISTS incidents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
      incident_key TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'agent',
      playbook TEXT NOT NULL,
      severity TEXT NOT NULL,
      title TEXT NOT NULL,
      incident_json TEXT NOT NULL,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      resolved_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_incidents_open ON incidents(machine_id, incident_key) WHERE resolved_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_incidents_seen ON incidents(last_seen_at);
    CREATE TABLE IF NOT EXISTS incident_runs (
      run_id TEXT PRIMARY KEY,
      machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
      incident_key TEXT NOT NULL,
      fix_id TEXT NOT NULL,
      requested_by TEXT,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      steps_json TEXT,
      verify_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_incident_runs_started ON incident_runs(started_at);
  `);
  if (!db.prepare("SELECT 1 FROM alert_rules WHERE kind = 'incident'").get()) {
    db.prepare("INSERT INTO alert_rules (kind, threshold, comparison, sustained_seconds, enabled) VALUES ('incident', NULL, NULL, 0, 1)").run();
  }
  const machineCols3 = new Set((db.prepare('PRAGMA table_info(machines)').all() as { name: string }[]).map(c => c.name));
  if (!machineCols3.has('lan_ip')) safeAddColumn(db, 'ALTER TABLE machines ADD COLUMN lan_ip TEXT');
  if (!machineCols3.has('incident_fixes_enabled')) safeAddColumn(db, 'ALTER TABLE machines ADD COLUMN incident_fixes_enabled TEXT');
  // Free-text site tag the agent registers via MACHINE_SITE ("lab", "cloud");
  // the UI shows it as given and groups machines by it (lib/site.ts).
  if (!machineCols3.has('site')) safeAddColumn(db, 'ALTER TABLE machines ADD COLUMN site TEXT');
  const alertCfgCols = new Set((db.prepare('PRAGMA table_info(alert_config)').all() as { name: string }[]).map(c => c.name));
  if (!alertCfgCols.has('dashboard_public_url')) safeAddColumn(db, 'ALTER TABLE alert_config ADD COLUMN dashboard_public_url TEXT');
}

// Convert a timestamp string to ms-since-epoch, handling BOTH formats SQLite
// can produce in this codebase:
//   - 'YYYY-MM-DD HH:MM:SS'    (CURRENT_TIMESTAMP — no Z)
//   - 'YYYY-MM-DDTHH:MM:SS.sssZ' (ISO with Z — app-written via new Date().toISOString())
// This mismatch is a known correctness hazard; six routes
// were re-implementing it inline before this helper landed.
export function tsToMs(ts: string | null | undefined): number {
  if (!ts) return 0;
  const normalized = ts.endsWith('Z') ? ts : ts.replace(' ', 'T') + 'Z';
  return new Date(normalized).getTime();
}

export interface EventInput {
  kind: string;
  target?: string;
  machineId?: string;
  ok?: boolean;
  payload?: unknown;
}

// Append an event to the audit log. Best-effort — never throws into request handlers.
export function logEvent(input: EventInput): void {
  try {
    const db = getDb();
    db.prepare(
      `INSERT INTO events (kind, target, machine_id, ok, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      input.kind,
      input.target ?? null,
      input.machineId ?? null,
      input.ok === false ? 0 : 1,
      input.payload != null ? JSON.stringify(input.payload) : null,
      new Date().toISOString(),
    );
  } catch (err) {
    console.error('[events] logEvent failed:', err);
  }
}

// Cleanup old metrics (default: 7 days)
export function cleanupOldMetrics(daysToKeep = 7): void {
  const db = getDb();
  db.prepare(
    `DELETE FROM metrics WHERE timestamp < datetime('now', '-' || ? || ' days')`
  ).run(daysToKeep);
}

// Trim the audit log so the events table doesn't grow unboundedly. 30 days is plenty
// for "what happened recently" use cases; older history isn't surfaced by any UI.
// Wrap created_at in datetime() — logEvent writes ISO-with-Z which lex-compares
// wrong against `datetime('now', ...)` (the 'T' separator > ' '). See sibling
// cleanups for the same fix.
export function cleanupOldEvents(daysToKeep = 30): void {
  const db = getDb();
  db.prepare(
    `DELETE FROM events WHERE datetime(created_at) < datetime('now', '-' || ? || ' days')`
  ).run(daysToKeep);
}

// Drop models whose last_seen is older than the threshold. This replaces the per-push
// "delete anything missing from this push" logic, which flapped models on transient
// backend probe failures. The agent pushes every 5s; 120s = ~24 missed pushes.
//
// Intentionally does NOT delete rows where last_seen IS NULL. Today every insert path
// sets last_seen, but the schema has no DEFAULT — adding the IS NULL clause would
// silently delete any future row inserted by a code path that forgot to set it.
// Failed inserts can't accumulate this way (the FK + UNIQUE guarantees), but the
// shape of the constraint deserves a less aggressive cleanup.
export function cleanupStaleModels(staleSeconds = 120): void {
  const db = getDb();
  // Wrap last_seen in datetime() so SQLite parses the ISO-with-Z format the app
  // writes ('2026-05-11T15:14:21.379Z') and normalizes it to the same shape as
  // datetime('now', ...) ('2026-05-11 15:14:21'). Without this wrap the string
  // comparison is broken because 'T' > ' ' in ASCII — and stale rows accumulate
  // forever. (See tsToMs above: SQLite CURRENT_TIMESTAMP vs ISO-with-Z mismatch.)
  db.prepare(
    `DELETE FROM models WHERE last_seen IS NOT NULL AND datetime(last_seen) < datetime('now', '-' || ? || ' seconds')`
  ).run(staleSeconds);
}

// Same idea, for backends. We hit this directly with the `exo` server being
// mis-detected as vllm on one host — fixing the detector made the agent stop
// pushing that backend, but the existing row stayed forever because backends
// upserts never delete. Now they do.
//
// Skip backends that still have models pointing at them — `models.backend_id`
// is RESTRICT (no ON DELETE action), so deleting a referenced backend throws
// FK and historically poisoned the rest of the stale-row cleanup chain. Those
// referenced-but-stale backends get logged once so the operator can see why
// the row didn't go (typically: the agent stopped emitting that backend type
// after a detector change, leaving orphaned models that need a separate decision).
export function cleanupStaleBackends(staleSeconds = 120): void {
  const db = getDb();
  // Surface the orphans-with-models that we're refusing to delete (rate-limited
  // by the natural 60s scheduler — one log line per run, not per row).
  const blocked = db.prepare(
    `SELECT b.id, b.machine_id, b.type, b.last_seen, count(m.id) AS model_count
     FROM backends b
     JOIN models m ON m.backend_id = b.id
     WHERE b.last_seen IS NOT NULL
       AND datetime(b.last_seen) < datetime('now', '-' || ? || ' seconds')
     GROUP BY b.id`
  ).all(staleSeconds) as Array<{ id: number; machine_id: string; type: string; last_seen: string; model_count: number }>;
  if (blocked.length > 0) {
    console.warn(`[db] cleanupStaleBackends: ${blocked.length} stale backend(s) retained because models still reference them:`,
      blocked.map(b => `${b.machine_id}/${b.type} (id=${b.id}, ${b.model_count} models, last_seen ${b.last_seen})`).join('; '));
  }
  db.prepare(
    `DELETE FROM backends
     WHERE last_seen IS NOT NULL
       AND datetime(last_seen) < datetime('now', '-' || ? || ' seconds')
       AND NOT EXISTS (SELECT 1 FROM models m WHERE m.backend_id = backends.id)`
  ).run(staleSeconds);
}

// 7-day retention for gateway request logs — same window as `metrics`. Each row
// is small (~80 bytes), so a busy fleet at 1 call/sec keeps roughly 600k rows.
export function cleanupOldGatewayRequests(daysToKeep = 7): void {
  const db = getDb();
  db.prepare(
    `DELETE FROM gateway_requests WHERE datetime(ts) < datetime('now', '-' || ? || ' days')`
  ).run(daysToKeep);
}

// Drop instance rows that stop being pushed for >120s.
//
// Normally the metrics-push handler has already marked them gone_at + emitted
// a model_instance_stopped event before we reach here (so deletion is just
// table maintenance). BUT when an agent goes silent entirely — host crash,
// network loss, agent process dies — no push runs the per-port diff, so any
// surviving rows still have gone_at IS NULL. We emit the missing
// model_instance_stopped event here so the audit log never loses a lifecycle
// transition just because the agent stopped reporting.
export function cleanupStaleInstances(staleSeconds = 120): void {
  const db = getDb();
  const stale = db.prepare(
    `SELECT machine_id, port, backend, pid, model_names, endpoint, gone_at
     FROM model_instances
     WHERE datetime(last_seen) < datetime('now', '-' || ? || ' seconds')`
  ).all(staleSeconds) as Array<{
    machine_id: string;
    port: number;
    backend: string;
    pid: number | null;
    model_names: string;
    endpoint: string;
    gone_at: string | null;
  }>;
  for (const row of stale) {
    if (row.gone_at !== null) continue;  // already audited by the push handler
    let modelNames: unknown = undefined;
    try { modelNames = JSON.parse(row.model_names); } catch { /* leave undefined */ }
    logEvent({
      kind: 'model_instance_stopped',
      machineId: row.machine_id,
      target: String(row.port),
      ok: true,
      payload: {
        port: row.port,
        backend: row.backend,
        pid: row.pid ?? undefined,
        endpoint: row.endpoint,
        modelNames,
        reason: 'agent_silent',
      },
    });
  }
  db.prepare(
    `DELETE FROM model_instances WHERE datetime(last_seen) < datetime('now', '-' || ? || ' seconds')`
  ).run(staleSeconds);
}
