import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import type { Incident, IncidentRun } from '@fleetlight/shared';
import { initSchema } from '../db';
import {
  ingestAgentIncidents, syncDashboardIncidents, upsertIncidentRuns, listIncidents, listRuns, getRun,
  openCriticalIncidents, incidentSummary, setFixState, readFixStates, cleanupOldIncidents, isIncidentOpen,
} from '../incidents/store';

function db() {
  const d = new Database(':memory:');
  initSchema(d);
  d.prepare("INSERT INTO machines (id, name, ip, port) VALUES ('mac-studio', 'Mac Studio', '10.0.0.2', 3001)").run();
  d.prepare("INSERT INTO machines (id, name, ip, port) VALUES ('gpu-box-1', 'GPU Box 1', '10.0.0.4', 3001)").run();
  return d;
}
const inc = (key: string, severity: Incident['severity'] = 'critical', title = key): Incident => ({
  key, playbook: 'crash-loop', severity, title, summary: 's', since: '2026-01-27T09:00:00.000Z', evidence: [], fixes: [],
});
const T = (min: number) => new Date(Date.UTC(2026, 0, 27, 9, min)).toISOString();
const run = (over: Partial<IncidentRun> = {}): IncidentRun => ({
  runId: 'r1', incidentKey: 'crash-loop:pm2:x', fixId: 'stop', status: 'running', startedAt: T(1), steps: [], ...over,
});

describe('incident store', () => {
  it('opens, updates and resolves agent incidents per machine', () => {
    const d = db();
    expect(ingestAgentIncidents(d, 'mac-studio', [inc('a'), inc('b')], T(0))).toEqual({ opened: ['a', 'b'], resolved: [] });
    expect(ingestAgentIncidents(d, 'mac-studio', [inc('a', 'critical', 'a v2')], T(3))).toEqual({ opened: [], resolved: ['b'] });
    const rows = listIncidents(d, Date.parse(T(4)));
    const a = rows.find(r => r.incident.key === 'a')!;
    expect(a).toMatchObject({ machineName: 'Mac Studio', firstSeenAt: T(0), lastSeenAt: T(3), resolvedAt: null });
    expect(a.incident.title).toBe('a v2');
    expect(rows.find(r => r.incident.key === 'b')?.resolvedAt).toBe(T(3));
  });

  it('a recurring incident opens a new row after it resolved', () => {
    const d = db();
    ingestAgentIncidents(d, 'mac-studio', [inc('a')], T(0));
    ingestAgentIncidents(d, 'mac-studio', [], T(3));
    expect(ingestAgentIncidents(d, 'mac-studio', [inc('a')], T(5)).opened).toEqual(['a']);
  });

  it('a short gap in reports (agent restart) does not resolve, a longer one does', () => {
    const d = db();
    ingestAgentIncidents(d, 'mac-studio', [inc('a')], T(0));
    const thirtySecondsLater = new Date(Date.parse(T(0)) + 30_000).toISOString();
    expect(ingestAgentIncidents(d, 'mac-studio', [], thirtySecondsLater).resolved).toEqual([]);
    expect(ingestAgentIncidents(d, 'mac-studio', [inc('a')], T(1)).opened).toEqual([]);
    expect(ingestAgentIncidents(d, 'mac-studio', [], T(3)).resolved).toEqual(['a']);
  });

  it('agent pushes never resolve dashboard incidents, and the reverse', () => {
    const d = db();
    syncDashboardIncidents(d, [{ machineId: 'mac-studio', incident: inc('zombie:8090') }], T(0));
    ingestAgentIncidents(d, 'mac-studio', [inc('a')], T(1));
    expect(listIncidents(d, Date.parse(T(2))).filter(r => r.resolvedAt == null).map(r => r.incident.key).sort()).toEqual(['a', 'zombie:8090']);
    syncDashboardIncidents(d, [], T(2));
    const open = listIncidents(d, Date.parse(T(3))).filter(r => r.resolvedAt == null);
    expect(open.map(r => r.incident.key)).toEqual(['a']);
  });

  it('skips dashboard incidents for unknown machines', () => {
    const d = db();
    expect(() => syncDashboardIncidents(d, [{ machineId: 'ghost', incident: inc('zombie:1') }], T(0))).not.toThrow();
    expect(listIncidents(d, Date.parse(T(1)))).toEqual([]);
  });

  it('only fresh critical incidents feed alerts and the summary', () => {
    const d = db();
    ingestAgentIncidents(d, 'mac-studio', [inc('a'), inc('w', 'warn')], T(0));
    ingestAgentIncidents(d, 'gpu-box-1', [inc('old')], T(0));
    ingestAgentIncidents(d, 'mac-studio', [inc('a'), inc('w', 'warn')], T(5));
    const now = Date.parse(T(6));
    expect(openCriticalIncidents(d, now)).toEqual([{ machineId: 'mac-studio', incidentKey: 'a', title: 'a' }]);
    expect(incidentSummary(d, now)).toEqual({ open: 2, critical: 1 });
  });

  it('upserts runs and reports each finish once', () => {
    const d = db();
    expect(upsertIncidentRuns(d, 'mac-studio', [run({ requestedBy: '10.0.0.110' })])).toEqual([]);
    const done = run({ status: 'succeeded', finishedAt: T(2), verify: { ok: true, details: ['ok'] } });
    expect(upsertIncidentRuns(d, 'mac-studio', [done]).map(r => r.runId)).toEqual(['r1']);
    expect(upsertIncidentRuns(d, 'mac-studio', [done])).toEqual([]);
    const r = getRun(d, 'r1')!;
    expect(r).toMatchObject({ status: 'succeeded', requestedBy: '10.0.0.110', machineName: 'Mac Studio' });
    expect(r.verify).toEqual({ ok: true, details: ['ok'] });
    expect(listRuns(d).map(x => x.runId)).toEqual(['r1']);
  });

  it('stores the reported fix state only when it changes', () => {
    const d = db();
    setFixState(d, 'mac-studio', ['port-taken', 'crash-loop']);
    setFixState(d, 'gpu-box-1', []);
    expect(readFixStates(d)).toEqual({ 'mac-studio': ['crash-loop', 'port-taken'], 'gpu-box-1': [] });
  });

  it('drops resolved incidents after 30 days and runs after 90', () => {
    const d = db();
    ingestAgentIncidents(d, 'mac-studio', [inc('a')], '2025-11-08T00:00:00.000Z');
    ingestAgentIncidents(d, 'mac-studio', [], '2025-11-09T00:00:00.000Z');
    upsertIncidentRuns(d, 'mac-studio', [run({ startedAt: '2025-10-01T00:00:00.000Z' })]);
    cleanupOldIncidents(d, Date.parse(T(0)));
    expect(listIncidents(d, Date.parse(T(0)), 365 * 86_400_000)).toEqual([]);
    expect(listRuns(d)).toEqual([]);
  });

  it('a fix may only target an incident that is open and freshly reported', () => {
    const d = db();
    syncDashboardIncidents(d, [{ machineId: 'mac-studio', incident: inc('zombie:8091') }], T(0));
    expect(isIncidentOpen(d, 'mac-studio', 'zombie:8091', Date.parse(T(1)))).toBe(true);
    expect(isIncidentOpen(d, 'mac-studio', 'zombie:8091', Date.parse(T(5)))).toBe(false); // not re-reported: stale
    expect(isIncidentOpen(d, 'gpu-box-1', 'zombie:8091', Date.parse(T(1)))).toBe(false);
    syncDashboardIncidents(d, [], T(2)); // the zombie healed
    expect(isIncidentOpen(d, 'mac-studio', 'zombie:8091', Date.parse(T(2)))).toBe(false);
  });
});

