// Centralized alert evaluator. Single setInterval per Next.js process, lazily
// initialized via scheduleAlertEvaluator() (called from getDb()).
//
// Each tick:
//   1. Pull current state (machines + latest metric, configured rules, prior alert_state)
//   2. For every machine × every applicable rule, compute `triggered`
//   3. Sustained rules: track `candidate_since`; only fire after sustained_seconds elapsed
//   4. Diff vs alert_state -> rise / fall sets
//   5. Persist, log to events, POST webhook, broadcast over SSE

import type Database from 'better-sqlite3';
import { getDb, logEvent, tsToMs } from '../db';
import { getBrand } from '../brand';
import { publish } from './broadcaster';
import { buildPayload, buildTextPayload, postWebhook } from './webhook';
import type {
  AlertConfig, AlertKind, AlertRule, AlertState,
} from './types';
import { RULE_SEVERITY } from './types';
import { listGateways, getStatus as getGatewayStatus } from '../litellm/probe';
import { openCriticalIncidents } from '../incidents/store';
import { incidentUrl, publicBaseUrl } from '../incidents/notify';
import { describePaths, getPathStatus, probePaths } from './pathProbe';

const EVAL_INTERVAL_MS = 10_000;

let scheduled = false;
export function scheduleAlertEvaluator(): void {
  if (scheduled) return;
  scheduled = true;
  // Defer the first tick a hair so the rest of getDb() finishes initializing.
  setTimeout(() => evaluateOnce().catch(err => console.error('[alerts]', err)), 1500);
  setInterval(() => evaluateOnce().catch(err => console.error('[alerts]', err)), EVAL_INTERVAL_MS).unref();
}

interface MachineSnapshot {
  id: string;
  name: string;
  ip: string;
  vpnIp: string | null;
  lanIp: string | null;
  port: number;
  cpuPercent: number | null;
  gpuPercent: number | null;
  ramUsedGb: number | null;
  ramTotalGb: number | null;
  diskUsedGb: number | null;
  diskTotalGb: number | null;
  gpuTempC: number | null;
  metricLagMs: number;
  heartbeatLagMs: number;
  subStatus: 'live' | 'lagging' | 'silent' | 'down';
}

interface CandidateKey {
  ruleId: number;
  machineId: string | null;
  context: string; // canonical JSON
}

async function evaluateOnce(): Promise<void> {
  const db = getDb();

  const config = readConfig(db);
  const rules = readRules(db);
  const machines = readMachineSnapshots(db);

  // With zero enabled rules there are no candidates, but applyCandidates must
  // still run: its resolve loop is what clears previously-fired alerts. An
  // early return here would freeze active alerts forever once the user
  // disables the last rule in Settings.
  const candidates = rules.length > 0 ? computeCandidates(rules, machines, publicBaseUrl(db)) : [];
  applyCandidates(db, candidates, config);
}

interface ConfigRow {
  webhook_url: string | null;
  webhook_resolve_enabled: number;
  panel_show_resolved_seconds: number;
  dashboard_public_url: string | null;
}

function readConfig(db: Database.Database): AlertConfig {
  const row = db.prepare(
    'SELECT webhook_url, webhook_resolve_enabled, panel_show_resolved_seconds, dashboard_public_url FROM alert_config WHERE id = 1',
  ).get() as ConfigRow | undefined;
  return {
    webhookUrl: row?.webhook_url ?? null,
    webhookResolveEnabled: (row?.webhook_resolve_enabled ?? 1) === 1,
    panelShowResolvedSeconds: row?.panel_show_resolved_seconds ?? 0,
    dashboardPublicUrl: row?.dashboard_public_url ?? null,
  };
}

interface RuleRow {
  id: number;
  kind: string;
  threshold: number | null;
  comparison: string | null;
  sustained_seconds: number;
  enabled: number;
  updated_at: string;
}

function readRules(db: Database.Database, enabledOnly = true): AlertRule[] {
  const rows = db.prepare(
    `SELECT id, kind, threshold, comparison, sustained_seconds, enabled, updated_at FROM alert_rules${enabledOnly ? ' WHERE enabled = 1' : ''}`,
  ).all() as RuleRow[];
  return rows.map(r => ({
    id: r.id,
    kind: r.kind as AlertKind,
    threshold: r.threshold,
    comparison: (r.comparison as 'gte' | 'lte' | null),
    sustainedSeconds: r.sustained_seconds,
    enabled: r.enabled === 1,
    updatedAt: r.updated_at,
  }));
}

interface MachineRow {
  id: string;
  name: string;
  ip: string;
  vpn_ip: string | null;
  lan_ip: string | null;
  port: number;
  last_heartbeat_at: string | null;
  created_at: string;
}

interface MetricRow {
  cpu_percent: number;
  gpu_percent: number | null;
  ram_used_gb: number;
  ram_total_gb: number;
  disk_used_gb: number;
  disk_total_gb: number;
  gpu_temp_c: number | null;
  timestamp: string;
}

function readMachineSnapshots(db: Database.Database): MachineSnapshot[] {
  const machines = db.prepare(
    'SELECT id, name, ip, vpn_ip, lan_ip, port, last_heartbeat_at, created_at FROM machines',
  ).all() as MachineRow[];
  const now = Date.now();
  const out: MachineSnapshot[] = [];
  // Prepared once per tick, not once per machine (same hoist as
  // state/stream/route.ts::dbMachinesSnapshot).
  const latestStmt = db.prepare(
    'SELECT cpu_percent, gpu_percent, ram_used_gb, ram_total_gb, disk_used_gb, disk_total_gb, gpu_temp_c, timestamp FROM metrics WHERE machine_id = ? ORDER BY timestamp DESC LIMIT 1',
  );
  for (const m of machines) {
    const lm = latestStmt.get(m.id) as MetricRow | undefined;
    const metricMs = tsToMs(lm?.timestamp);
    // created_at fallback: a freshly registered machine has no heartbeat and
    // no metric row yet — without it hbMs is 0, the machine reads as 'down',
    // and machine_offline fires spuriously. Keep in sync with
    // app/api/state/stream/route.ts.
    const hbMs = tsToMs(m.last_heartbeat_at) || metricMs || tsToMs(m.created_at);
    const metricLag = now - metricMs;
    const hbLag = now - hbMs;
    const subStatus =
      metricLag < 15_000 ? 'live' :
      metricLag < 30_000 ? 'lagging' :
      hbLag < 120_000 ? 'silent' : 'down';
    out.push({
      id: m.id,
      name: m.name,
      ip: m.ip,
      vpnIp: m.vpn_ip,
      lanIp: m.lan_ip,
      port: m.port,
      cpuPercent: lm?.cpu_percent ?? null,
      gpuPercent: lm?.gpu_percent ?? null,
      ramUsedGb: lm?.ram_used_gb ?? null,
      ramTotalGb: lm?.ram_total_gb ?? null,
      diskUsedGb: lm?.disk_used_gb ?? null,
      diskTotalGb: lm?.disk_total_gb ?? null,
      gpuTempC: lm?.gpu_temp_c ?? null,
      metricLagMs: metricLag,
      heartbeatLagMs: hbLag,
      subStatus,
    });
  }
  return out;
}

interface Candidate {
  rule: AlertRule;
  machineId: string | null;
  machineName: string | null;
  context: Record<string, unknown> | null;
  triggered: boolean;
  message: string;
}

function computeCandidates(rules: AlertRule[], machines: MachineSnapshot[], publicBase: string): Candidate[] {
  const out: Candidate[] = [];

  for (const rule of rules) {
    switch (rule.kind) {
      case 'machine_offline': {
        for (const m of machines) {
          const triggered = m.subStatus === 'silent' || m.subStatus === 'down';
          if (m.subStatus === 'down') probePaths({ id: m.id, vpnIp: m.vpnIp ?? m.ip, lanIp: m.lanIp, port: m.port });
          const paths = m.subStatus === 'down' ? describePaths(getPathStatus(m.id)) : null;
          out.push({
            rule,
            machineId: m.id,
            machineName: m.name,
            context: { subStatus: m.subStatus, lagMs: m.metricLagMs, ...(paths ? { paths } : {}) },
            triggered,
            message: triggered
              ? `${m.subStatus === 'down' ? 'host unreachable' : 'agent silent'}${paths ? ` (${paths})` : ''} (${formatLag(m.metricLagMs)})`
              : `online`,
          });
        }
        break;
      }

      case 'endpoint_missing': {
        // Desired-state check: every enabled expected endpoint must have a
        // live model_instances row. Only evaluated while the machine itself
        // is online — when the whole host is silent/down, machine_offline
        // owns the signal and per-endpoint alerts would just be noise.
        const db = getDb();
        const expected = db.prepare(
          'SELECT machine_id, port, label FROM expected_endpoints WHERE enabled = 1',
        ).all() as Array<{ machine_id: string; port: number; label: string }>;
        if (expected.length === 0) break;
        const liveRows = db.prepare(
          'SELECT machine_id, port FROM model_instances WHERE gone_at IS NULL',
        ).all() as Array<{ machine_id: string; port: number }>;
        const live = new Set(liveRows.map(r => `${r.machine_id}:${r.port}`));
        for (const e of expected) {
          const m = machines.find(x => x.id === e.machine_id);
          if (!m || (m.subStatus !== 'live' && m.subStatus !== 'lagging')) continue;
          const missing = !live.has(`${e.machine_id}:${e.port}`);
          out.push({
            rule,
            machineId: e.machine_id,
            machineName: m.name,
            // port+label are stable keys, so canonicalContext keeps them and
            // the alert dedupes correctly per endpoint.
            context: { port: e.port, label: e.label },
            triggered: missing,
            message: missing
              ? `expected endpoint :${e.port} (${e.label}) is not serving`
              : `endpoint :${e.port} serving`,
          });
        }
        break;
      }

      case 'litellm_gateway': {
        // The client-facing URL: fire when a registered gateway is unreachable /
        // not ready, or when LiteLLM itself reports deployments unhealthy.
        // Unhealthy deployments whose target machine is OFFLINE don't count:
        // machine_offline owns that signal (as for endpoint_missing), and one
        // offline machine would otherwise raise a second alert here.
        // Keyed by the gateway's machine (alert_state.machine_id is NOT NULL);
        // a gateway with no machine can't alert — the LiteLLM page still shows it.
        for (const g of listGateways()) {
          if (!g.machineId) continue;
          const machine = machines.find(m => m.id === g.machineId);
          const s = getGatewayStatus(g.id);
          if (!s) continue; // not probed yet this process lifetime
          const offlineTarget = (id?: string) => !!id && (() => {
            const m = machines.find(x => x.id === id);
            return !m || m.subStatus === 'silent' || m.subStatus === 'down';
          })();
          const unhealthy = s.deployments.filter(d => d.health === 'unhealthy' && !offlineTarget(d.machineId));
          const reason = !s.reachable ? 'unreachable'
            : !s.ready ? `not ready${s.db && s.db !== 'connected' ? ` (db ${s.db})` : ''}`
            : unhealthy.length > 0 ? `${unhealthy.length} deployment${unhealthy.length === 1 ? '' : 's'} unhealthy: ${[...new Set(unhealthy.map(d => d.alias))].slice(0, 4).join(', ')}${unhealthy.length > 4 ? ', …' : ''}`
            : null;
          out.push({
            rule,
            machineId: g.machineId,
            machineName: machine?.name ?? g.machineId,
            context: { gatewayId: g.id, name: g.name, site: g.site },
            triggered: reason !== null,
            message: reason ? `LiteLLM ${g.name}: ${reason}` : `LiteLLM ${g.name} healthy`,
          });
        }
        break;
      }

      case 'incident': {
        // Agents already require persistence before reporting (≥5 restarts,
        // 15-min Metal window, 3 zombie probes), so these fire at once.
        // Only fresh critical incidents: a silent machine's are owned by machine_offline.
        for (const r of openCriticalIncidents(getDb())) {
          const machine = machines.find(m => m.id === r.machineId);
          out.push({
            rule,
            machineId: r.machineId,
            machineName: machine?.name ?? r.machineId,
            context: { incidentKey: r.incidentKey, title: r.title, url: incidentUrl(publicBase, r.machineId, r.incidentKey) },
            triggered: true,
            message: r.title,
          });
        }
        break;
      }

      case 'cpu':
      case 'gpu':
      case 'ram':
      case 'disk':
      case 'gpu_temp': {
        if (rule.threshold == null || !rule.comparison) break;
        for (const m of machines) {
          if (m.subStatus !== 'live') continue; // skip stale data
          const value = readValue(rule.kind, m);
          if (value == null) continue;
          const triggered = rule.comparison === 'gte' ? value >= rule.threshold : value <= rule.threshold;
          out.push({
            rule,
            machineId: m.id,
            machineName: m.name,
            context: { value: roundTo(value, 1), threshold: rule.threshold },
            triggered,
            message: triggered
              ? `${rule.kind} ${roundTo(value, 1)}${unitFor(rule.kind)} ${rule.comparison === 'gte' ? '≥' : '≤'} ${rule.threshold}${unitFor(rule.kind)}`
              : `${rule.kind} ${roundTo(value, 1)}${unitFor(rule.kind)}`,
          });
        }
        break;
      }
    }
  }

  return out;
}

function readValue(kind: AlertKind, m: MachineSnapshot): number | null {
  switch (kind) {
    case 'cpu': return m.cpuPercent;
    case 'gpu': return m.gpuPercent;
    case 'ram':
      if (m.ramUsedGb == null || m.ramTotalGb == null || m.ramTotalGb <= 0) return null;
      return (m.ramUsedGb / m.ramTotalGb) * 100;
    case 'disk':
      if (m.diskUsedGb == null || m.diskTotalGb == null || m.diskTotalGb <= 0) return null;
      return (m.diskUsedGb / m.diskTotalGb) * 100;
    case 'gpu_temp': return m.gpuTempC;
    default: return null;
  }
}

function unitFor(kind: AlertKind): string {
  return kind === 'gpu_temp' ? '°C' : '%';
}

function roundTo(v: number, dp: number): number {
  const m = Math.pow(10, dp);
  return Math.round(v * m) / m;
}

function formatLag(ms: number): string {
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m`;
  return `${Math.floor(ms / 3_600_000)}h`;
}

interface StateRow {
  id: number;
  rule_id: number;
  machine_id: string | null;
  context: string | null;
  fired_at: string | null;
  candidate_since: string | null;
}

function applyCandidates(db: Database.Database, candidates: Candidate[], config: AlertConfig): void {
  const existing = db.prepare(
    'SELECT id, rule_id, machine_id, context, fired_at, candidate_since FROM alert_state',
  ).all() as StateRow[];

  const existingByKey = new Map<string, StateRow>();
  for (const r of existing) existingByKey.set(stateKey(r.rule_id, r.machine_id, canonicalFromStored(r.context)), r);

  const now = new Date();
  const nowIso = now.toISOString();
  const seenKeys = new Set<string>();

  const insertCandidate = db.prepare(
    'INSERT INTO alert_state (rule_id, machine_id, context, fired_at, candidate_since) VALUES (?, ?, ?, ?, ?)',
  );
  const updateCandidate = db.prepare(
    'UPDATE alert_state SET fired_at = ?, candidate_since = COALESCE(candidate_since, ?), context = ? WHERE id = ?',
  );
  const deleteState = db.prepare('DELETE FROM alert_state WHERE id = ?');
  const updateContext = db.prepare('UPDATE alert_state SET context = ? WHERE id = ?');

  // All rules (disabled included), not just this tick's candidates — the
  // resolve loop below needs the rule kind to emit alert.resolve for alerts
  // whose rule was just disabled, which never appear as candidates.
  const rulesById = new Map<number, AlertRule>();
  for (const r of readRules(db, false)) rulesById.set(r.id, r);

  // Helper to fan out webhook + log on rise / resolve.
  const onRise = (alert: AlertState) => {
    logEvent({
      kind: 'alert.fire',
      target: alert.machineName ?? undefined,
      machineId: alert.machineId ?? undefined,
      ok: false, // alerts are by definition bad
      payload: { rule: alert.ruleKind, context: alert.context, message: alert.message },
    });
    if (config.webhookUrl) postWebhook(config.webhookUrl, buildPayload('fire', alert)).catch(() => { /* */ });
  };
  const onResolve = (alert: AlertState) => {
    logEvent({
      kind: 'alert.resolve',
      target: alert.machineName ?? undefined,
      machineId: alert.machineId ?? undefined,
      ok: true,
      payload: { rule: alert.ruleKind, context: alert.context },
    });
    if (config.webhookUrl && config.webhookResolveEnabled) {
      postWebhook(config.webhookUrl, buildPayload('resolve', alert)).catch(() => { /* */ });
    }
  };

  for (const c of candidates) {
    if (!c.triggered) continue;
    // Dedupe key strips flapping values (canonicalContext); the stored context
    // keeps the full object so readActiveAlerts can render value/subStatus.
    const key = stateKey(c.rule.id, c.machineId, canonicalContext(c.context));
    seenKeys.add(key);
    const ctxStore = c.context ? JSON.stringify(c.context) : null;

    const prior = existingByKey.get(key);
    if (!prior) {
      // New candidate. If sustained_seconds == 0, fire immediately. Otherwise
      // record candidate_since and wait for the next tick.
      if (c.rule.sustainedSeconds === 0) {
        insertCandidate.run(c.rule.id, c.machineId, ctxStore, nowIso, nowIso);
        onRise(toAlertState({ id: 0, rule_id: c.rule.id, machine_id: c.machineId, context: ctxStore, fired_at: nowIso, candidate_since: nowIso }, c, c.message));
      } else {
        insertCandidate.run(c.rule.id, c.machineId, ctxStore, null, nowIso);
      }
    } else {
      // Existing candidate. If not yet fired, check if sustained window has elapsed.
      if (prior.fired_at == null) {
        const since = prior.candidate_since ? tsToMs(prior.candidate_since) : Date.now();
        const elapsed = Date.now() - since;
        if (elapsed >= c.rule.sustainedSeconds * 1000) {
          updateCandidate.run(nowIso, prior.candidate_since ?? nowIso, ctxStore, prior.id);
          onRise(toAlertState({ ...prior, fired_at: nowIso, context: ctxStore }, c, c.message));
        }
      }
      // Already fired: leave it alone — except machine_offline, which fires at
      // 'silent' and only later learns 'down' and which paths fail; keep its
      // stored context current and say once in Slack what the paths showed.
      else if (c.rule.kind === 'machine_offline') {
        const u = offlineContextUpdate(prior.context ? (safeJSON(prior.context) as Record<string, unknown> | null) : null, c.context);
        if (u.changed) updateContext.run(ctxStore, prior.id);
        if (u.newPaths && config.webhookUrl) {
          postWebhook(config.webhookUrl, buildTextPayload(`🔎 ${getBrand().slack.prefix} ${c.machineName ?? c.machineId ?? 'unknown'} · host unreachable (${u.newPaths})`)).catch(() => { /* */ });
        }
      }
    }
  }

  // Resolve: anything in alert_state that wasn't seen this tick.
  for (const prior of existing) {
    const key = stateKey(prior.rule_id, prior.machine_id, canonicalFromStored(prior.context));
    if (seenKeys.has(key)) continue;
    const rule = rulesById.get(prior.rule_id);
    deleteState.run(prior.id);
    // If the prior never fired (was a candidate that fizzled), no resolve emit.
    if (prior.fired_at == null) continue;
    if (!rule) continue;
    const machine = prior.machine_id ? readMachineName(db, prior.machine_id) : null;
    const alert = toAlertState(prior, undefined, '');
    alert.ruleKind = rule.kind;
    alert.severity = RULE_SEVERITY[rule.kind];
    alert.machineName = machine;
    alert.message = `resolved`;
    onResolve(alert);
  }

  // Recompute the current active set + broadcast.
  const active = readActiveAlerts(db);
  publish(active);
}

function readMachineName(db: Database.Database, id: string): string | null {
  const row = db.prepare('SELECT name FROM machines WHERE id = ?').get(id) as { name: string } | undefined;
  return row?.name ?? null;
}

function stateKey(ruleId: number, machineId: string | null, context: string | null): string {
  return `${ruleId}|${machineId ?? ''}|${context ?? ''}`;
}

export function canonicalContext(context: Record<string, unknown> | null): string {
  if (!context) return '';
  // Only stable keys make it into the dedupe key — not every value (which can flap).
  // For threshold rules we omit the live value.
  // Reachability paths, an incident's title (it carries restart counts) and
  // its public URL change while the alert stays the same alert.
  // Used ONLY for stateKey; the alert_state.context column stores the full
  // context so the active-alert messages can render value/subStatus.
  const keep: Record<string, unknown> = {};
  for (const k of Object.keys(context).sort()) {
    if (k === 'value' || k === 'lagMs' || k === 'subStatus' || k === 'paths' || k === 'title' || k === 'url') continue;
    keep[k] = (context as Record<string, unknown>)[k];
  }
  return JSON.stringify(keep);
}

// Canonicalize a context string as stored in alert_state, for key matching
// against this tick's candidates. Also tolerates legacy rows that stored the
// already-stripped canonical form.
function canonicalFromStored(context: string | null): string {
  if (!context) return '';
  const parsed = safeJSON(context);
  if (!parsed || typeof parsed !== 'object') return context;
  return canonicalContext(parsed as Record<string, unknown>);
}

function safeJSON(s: string): unknown {
  try { return JSON.parse(s); } catch { return null; }
}

function toAlertState(row: StateRow, c: Candidate | undefined, message: string): AlertState {
  const ctx = row.context ? (safeJSON(row.context) as Record<string, unknown> | null) : null;
  const ruleKind = (c?.rule.kind ?? 'machine_offline') as AlertKind;
  return {
    id: row.id,
    ruleId: row.rule_id,
    ruleKind,
    machineId: row.machine_id,
    machineName: c?.machineName ?? null,
    context: ctx,
    firedAt: row.fired_at ?? new Date().toISOString(),
    severity: RULE_SEVERITY[ruleKind],
    message,
  };
}

export function readActiveAlerts(db: Database.Database = getDb()): AlertState[] {
  const rows = db.prepare(`
    SELECT s.id, s.rule_id, s.machine_id, s.context, s.fired_at,
           r.kind as rule_kind,
           m.name as machine_name
    FROM alert_state s
    JOIN alert_rules r ON r.id = s.rule_id
    LEFT JOIN machines m ON m.id = s.machine_id
    WHERE s.fired_at IS NOT NULL
    ORDER BY s.fired_at DESC
  `).all() as {
    id: number;
    rule_id: number;
    machine_id: string | null;
    context: string | null;
    fired_at: string;
    rule_kind: string;
    machine_name: string | null;
  }[];

  return rows.map(r => {
    const ctx = r.context ? (safeJSON(r.context) as Record<string, unknown> | null) : null;
    const ruleKind = r.rule_kind as AlertKind;
    return {
      id: r.id,
      ruleId: r.rule_id,
      ruleKind,
      machineId: r.machine_id,
      machineName: r.machine_name,
      context: ctx,
      firedAt: r.fired_at,
      severity: RULE_SEVERITY[ruleKind],
      message: renderActiveMessage(ruleKind, ctx),
    };
  });
}

export function renderActiveMessage(kind: AlertKind, ctx: Record<string, unknown> | null): string {
  switch (kind) {
    case 'machine_offline': {
      const base = ctx?.subStatus === 'down' ? 'host unreachable' : 'agent silent';
      return typeof ctx?.paths === 'string' ? `${base} (${ctx.paths})` : base;
    }
    case 'incident':
      return String(ctx?.title ?? ctx?.incidentKey ?? 'incident');
    case 'endpoint_missing':
      return `expected :${ctx?.port ?? '?'} (${ctx?.label ?? 'endpoint'}) not serving`;
    case 'litellm_gateway':
      return `LiteLLM ${ctx?.name ?? 'gateway'} degraded`;
    case 'cpu': case 'gpu': case 'ram': case 'disk':
      return `${kind} ${ctx?.value ?? '?'}% ≥ ${ctx?.threshold ?? '?'}%`;
    case 'gpu_temp':
      return `gpu_temp ${ctx?.value ?? '?'}°C ≥ ${ctx?.threshold ?? '?'}°C`;
    default: return kind;
  }
}

// Exported for tests. Compares only what the message shows (subStatus, paths);
// lagMs changes every tick and is not a reason to rewrite the row.
export function offlineContextUpdate(prior: Record<string, unknown> | null, next: Record<string, unknown> | null): { changed: boolean; newPaths: string | null } {
  const changed = prior?.subStatus !== next?.subStatus || prior?.paths !== next?.paths;
  const newPaths = typeof next?.paths === 'string' && next.paths !== prior?.paths ? next.paths : null;
  return { changed, newPaths };
}

