import type Database from 'better-sqlite3';
import type { Incident, IncidentRun } from '@fleetlight/shared';
import type { IncidentRow, IncidentRunRow, IncidentSummary } from './types';

type Source = 'agent' | 'dashboard';

// An open incident whose agent hasn't re-reported it for this long is stale
// (machine down or agent silent — machine_offline owns that signal).
export const FRESH_MS = 2 * 60_000;
// An agent incident resolves only after it has been missing this long: an
// agent restart empties its restart history for a scan or two, and a
// resolve-then-fire pair in Slack on every restart would be noise.
export const RESOLVE_GRACE_MS = 90_000;
const RESOLVED_KEEP_MS = 30 * 86_400_000;
const RUNS_KEEP_MS = 90 * 86_400_000;

function upsertOpen(db: Database.Database, machineId: string, source: Source, inc: Incident, nowIso: string): boolean {
  const row = db.prepare('SELECT id FROM incidents WHERE machine_id = ? AND incident_key = ? AND resolved_at IS NULL')
    .get(machineId, inc.key) as { id: number } | undefined;
  const json = JSON.stringify(inc);
  if (row) {
    db.prepare('UPDATE incidents SET source = ?, playbook = ?, severity = ?, title = ?, incident_json = ?, last_seen_at = ? WHERE id = ?')
      .run(source, inc.playbook, inc.severity, inc.title, json, nowIso, row.id);
    return false;
  }
  db.prepare(`INSERT INTO incidents (machine_id, incident_key, source, playbook, severity, title, incident_json, first_seen_at, last_seen_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(machineId, inc.key, source, inc.playbook, inc.severity, inc.title, json, nowIso, nowIso);
  return true;
}

// One agent push = that machine's complete incident list.
export function ingestAgentIncidents(db: Database.Database, machineId: string, incidents: Incident[], nowIso: string): { opened: string[]; resolved: string[] } {
  return db.transaction(() => {
    const opened = incidents.filter(i => upsertOpen(db, machineId, 'agent', i, nowIso)).map(i => i.key);
    const keep = new Set(incidents.map(i => i.key));
    const open = db.prepare("SELECT id, incident_key, last_seen_at FROM incidents WHERE machine_id = ? AND source = 'agent' AND resolved_at IS NULL")
      .all(machineId) as Array<{ id: number; incident_key: string; last_seen_at: string }>;
    const resolve = db.prepare('UPDATE incidents SET resolved_at = ? WHERE id = ?');
    const resolved: string[] = [];
    const nowMs = Date.parse(nowIso);
    for (const r of open) {
      if (keep.has(r.incident_key)) continue;
      if (nowMs - Date.parse(r.last_seen_at) < RESOLVE_GRACE_MS) continue;
      resolve.run(nowIso, r.id);
      resolved.push(r.incident_key);
    }
    return { opened, resolved };
  })();
}

// The dashboard's own detections (zombies), across all machines.
export function syncDashboardIncidents(db: Database.Database, list: Array<{ machineId: string; incident: Incident }>, nowIso: string): { opened: string[]; resolved: string[] } {
  return db.transaction(() => {
    const known = new Set((db.prepare('SELECT id FROM machines').all() as Array<{ id: string }>).map(m => m.id));
    const usable = list.filter(x => known.has(x.machineId));
    const opened = usable.filter(x => upsertOpen(db, x.machineId, 'dashboard', x.incident, nowIso)).map(x => x.incident.key);
    const keep = new Set(usable.map(x => `${x.machineId}\u0000${x.incident.key}`));
    const open = db.prepare("SELECT id, machine_id, incident_key FROM incidents WHERE source = 'dashboard' AND resolved_at IS NULL")
      .all() as Array<{ id: number; machine_id: string; incident_key: string }>;
    const resolve = db.prepare('UPDATE incidents SET resolved_at = ? WHERE id = ?');
    const resolved: string[] = [];
    for (const r of open) {
      if (keep.has(`${r.machine_id}\u0000${r.incident_key}`)) continue;
      resolve.run(nowIso, r.id);
      resolved.push(r.incident_key);
    }
    return { opened, resolved };
  })();
}

// Returns the runs that just reached a final status (for the Slack notice).
export function upsertIncidentRuns(db: Database.Database, machineId: string, runs: IncidentRun[]): IncidentRun[] {
  const get = db.prepare('SELECT status FROM incident_runs WHERE run_id = ?');
  const upsert = db.prepare(`
    INSERT INTO incident_runs (run_id, machine_id, incident_key, fix_id, requested_by, status, started_at, finished_at, steps_json, verify_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id) DO UPDATE SET
      status = excluded.status,
      finished_at = excluded.finished_at,
      steps_json = excluded.steps_json,
      verify_json = excluded.verify_json,
      requested_by = COALESCE(incident_runs.requested_by, excluded.requested_by)
  `);
  const finished: IncidentRun[] = [];
  db.transaction(() => {
    for (const r of runs) {
      const prev = get.get(r.runId) as { status: string } | undefined;
      upsert.run(r.runId, machineId, r.incidentKey, r.fixId, r.requestedBy ?? null, r.status, r.startedAt, r.finishedAt ?? null,
        JSON.stringify(r.steps), r.verify ? JSON.stringify(r.verify) : null);
      if (r.status !== 'running' && (!prev || prev.status === 'running')) finished.push(r);
    }
  })();
  return finished;
}

interface IncidentDbRow {
  id: number; machine_id: string; machine_name: string | null; source: string; incident_json: string;
  first_seen_at: string; last_seen_at: string; resolved_at: string | null;
}

export function listIncidents(db: Database.Database, nowMs = Date.now(), resolvedWithinMs = 86_400_000): IncidentRow[] {
  const since = new Date(nowMs - resolvedWithinMs).toISOString();
  const rows = db.prepare(`
    SELECT i.id, i.machine_id, m.name AS machine_name, i.source, i.incident_json, i.first_seen_at, i.last_seen_at, i.resolved_at
    FROM incidents i LEFT JOIN machines m ON m.id = i.machine_id
    WHERE i.resolved_at IS NULL OR i.resolved_at >= ?
    ORDER BY (i.resolved_at IS NULL) DESC, i.last_seen_at DESC
    LIMIT 200
  `).all(since) as IncidentDbRow[];
  return rows.map(r => ({
    id: r.id,
    machineId: r.machine_id,
    machineName: r.machine_name,
    source: r.source === 'dashboard' ? 'dashboard' : 'agent',
    incident: JSON.parse(r.incident_json) as Incident,
    firstSeenAt: r.first_seen_at,
    lastSeenAt: r.last_seen_at,
    resolvedAt: r.resolved_at,
  }));
}

interface RunDbRow {
  run_id: string; machine_id: string; machine_name: string | null; incident_key: string; fix_id: string;
  requested_by: string | null; status: IncidentRun['status']; started_at: string; finished_at: string | null;
  steps_json: string | null; verify_json: string | null;
}

const RUN_SELECT = `
  SELECT r.run_id, r.machine_id, m.name AS machine_name, r.incident_key, r.fix_id, r.requested_by, r.status,
         r.started_at, r.finished_at, r.steps_json, r.verify_json
  FROM incident_runs r LEFT JOIN machines m ON m.id = r.machine_id`;

function toRun(r: RunDbRow): IncidentRunRow {
  return {
    runId: r.run_id,
    machineId: r.machine_id,
    machineName: r.machine_name,
    incidentKey: r.incident_key,
    fixId: r.fix_id,
    ...(r.requested_by ? { requestedBy: r.requested_by } : {}),
    status: r.status,
    startedAt: r.started_at,
    ...(r.finished_at ? { finishedAt: r.finished_at } : {}),
    steps: r.steps_json ? JSON.parse(r.steps_json) : [],
    ...(r.verify_json ? { verify: JSON.parse(r.verify_json) } : {}),
  };
}

export function listRuns(db: Database.Database, limit = 20): IncidentRunRow[] {
  return (db.prepare(`${RUN_SELECT} ORDER BY r.started_at DESC LIMIT ?`).all(limit) as RunDbRow[]).map(toRun);
}

export function getRun(db: Database.Database, runId: string): IncidentRunRow | null {
  const r = db.prepare(`${RUN_SELECT} WHERE r.run_id = ?`).get(runId) as RunDbRow | undefined;
  return r ? toRun(r) : null;
}

export function openCriticalIncidents(db: Database.Database, nowMs = Date.now()): Array<{ machineId: string; incidentKey: string; title: string }> {
  const fresh = new Date(nowMs - FRESH_MS).toISOString();
  return (db.prepare(`
    SELECT machine_id, incident_key, title FROM incidents
    WHERE resolved_at IS NULL AND severity = 'critical' AND last_seen_at >= ?
    ORDER BY first_seen_at
  `).all(fresh) as Array<{ machine_id: string; incident_key: string; title: string }>)
    .map(r => ({ machineId: r.machine_id, incidentKey: r.incident_key, title: r.title }));
}

export function incidentSummary(db: Database.Database, nowMs = Date.now()): IncidentSummary {
  const fresh = new Date(nowMs - FRESH_MS).toISOString();
  const r = db.prepare(`
    SELECT COUNT(*) AS open, COALESCE(SUM(CASE WHEN severity = 'critical' THEN 1 ELSE 0 END), 0) AS critical
    FROM incidents WHERE resolved_at IS NULL AND last_seen_at >= ? AND severity != 'info'
  `).get(fresh) as { open: number; critical: number };
  return { open: r.open, critical: r.critical };
}

export function setFixState(db: Database.Database, machineId: string, fixesEnabled: string[]): void {
  const json = JSON.stringify([...fixesEnabled].sort());
  db.prepare("UPDATE machines SET incident_fixes_enabled = ? WHERE id = ? AND COALESCE(incident_fixes_enabled, '') != ?")
    .run(json, machineId, json);
}

export function readFixStates(db: Database.Database): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const r of db.prepare('SELECT id, incident_fixes_enabled FROM machines WHERE incident_fixes_enabled IS NOT NULL').all() as Array<{ id: string; incident_fixes_enabled: string }>) {
    try {
      const v = JSON.parse(r.incident_fixes_enabled) as unknown;
      out[r.id] = Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    } catch { out[r.id] = []; }
  }
  return out;
}

export function cleanupOldIncidents(db: Database.Database, nowMs = Date.now()): void {
  db.prepare('DELETE FROM incidents WHERE resolved_at IS NOT NULL AND resolved_at < ?').run(new Date(nowMs - RESOLVED_KEEP_MS).toISOString());
  db.prepare('DELETE FROM incident_runs WHERE started_at < ?').run(new Date(nowMs - RUNS_KEEP_MS).toISOString());
}

// A fix may only target an incident that is still open and was re-reported
// recently: a dialog left open after a zombie healed must not restart a
// healthy server (the agent can't re-detect zombies itself).
export function isIncidentOpen(db: Database.Database, machineId: string, key: string, nowMs = Date.now()): boolean {
  const fresh = new Date(nowMs - FRESH_MS).toISOString();
  return !!db.prepare('SELECT 1 FROM incidents WHERE machine_id = ? AND incident_key = ? AND resolved_at IS NULL AND last_seen_at >= ?')
    .get(machineId, key, fresh);
}
