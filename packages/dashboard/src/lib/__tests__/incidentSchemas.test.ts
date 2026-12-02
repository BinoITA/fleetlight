import { describe, it, expect } from 'vitest';
import {
  AgentMetricsPushSchema, AgentRegistrationSchema, IncidentFixRequestSchema, INCIDENT_PLAYBOOKS,
} from '@fleetlight/shared';

const basePush = {
  machineId: 'mac-studio',
  metrics: {
    cpuPercent: 10, gpuPercent: null, ramUsedGb: 100, ramTotalGb: 512,
    diskUsedGb: 1000, diskTotalGb: 4000, gpuTempC: null, cpuTempC: null,
    netInBytes: 0, netOutBytes: 0,
  },
  backends: [],
  models: [],
};

const incident = {
  key: 'crash-loop:pm2:llama-3.1-8b',
  playbook: 'crash-loop',
  severity: 'critical',
  title: 'llama-3.1-8b keeps restarting (40 restarts in 10 min)',
  summary: 'The pm2 service llama-3.1-8b is restarting over and over.',
  since: '2026-01-26T13:27:50.000Z',
  evidence: [{ label: 'supervisor', value: 'pm2' }],
  logTail: ['2026-01-26 16:09:33: ERROR: [Errno 48] address already in use'],
  ports: [8090],
  fixes: [{
    id: 'stop', label: 'Stop', description: 'Stop the service.', commands: ['pm2 stop llama-3.1-8b'],
    touchesModels: true, needsPassword: false, enabled: false, disabledReason: 'observe mode',
  }],
};

describe('incident wire schemas', () => {
  it('lists the five playbooks', () => {
    expect([...INCIDENT_PLAYBOOKS]).toEqual(['pm2-stale-session', 'zombie', 'crash-loop', 'dead-enabled', 'port-taken']);
  });

  it('accepts a push without incident fields (older agents)', () => {
    const r = AgentMetricsPushSchema.safeParse(basePush);
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.incidents).toBeUndefined();
  });

  it('accepts a push with incidents, runs and fixesEnabled', () => {
    const r = AgentMetricsPushSchema.safeParse({
      ...basePush,
      incidents: [incident],
      incidentRuns: [{
        runId: 'r1', incidentKey: incident.key, fixId: 'stop', status: 'running',
        startedAt: '2026-01-27T10:00:00.000Z', steps: [{ label: 'pm2 stop', command: 'pm2 stop x', ok: null }],
      }],
      fixesEnabled: ['crash-loop'],
    });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.incidents?.[0].key).toBe(incident.key);
      expect(r.data.incidentRuns?.[0].status).toBe('running');
      expect(r.data.fixesEnabled).toEqual(['crash-loop']);
    }
  });

  it('keeps the metrics when the incident list is malformed', () => {
    const r = AgentMetricsPushSchema.safeParse({ ...basePush, incidents: [{ key: 42 }] });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.incidents).toBeUndefined();
      expect(r.data.metrics.cpuPercent).toBe(10);
    }
  });

  it('accepts an unknown playbook from a newer agent', () => {
    const r = AgentMetricsPushSchema.safeParse({ ...basePush, incidents: [{ ...incident, playbook: 'disk-full' }] });
    expect(r.success && r.data.incidents?.[0].playbook).toBe('disk-full');
  });

  it('takes an optional lanIp and drops an invalid one without failing registration', () => {
    const reg = { machineId: 'gpu-box-1', name: 'GPU Box 1', ip: '10.0.0.4', port: 3001 };
    expect(AgentRegistrationSchema.parse({ ...reg, lanIp: '10.0.0.102' }).lanIp).toBe('10.0.0.102');
    const bad = AgentRegistrationSchema.safeParse({ ...reg, lanIp: 'not-an-ip' });
    expect(bad.success).toBe(true);
    if (bad.success) expect(bad.data.lanIp).toBeUndefined();
  });

  it('rejects a fix request whose password contains a newline', () => {
    expect(IncidentFixRequestSchema.safeParse({ incidentKey: 'crash-loop:systemd:demo', fixId: 'restart', password: 'a\nreboot' }).success).toBe(false);
    expect(IncidentFixRequestSchema.safeParse({ incidentKey: 'crash-loop:systemd:demo', fixId: 'restart', password: 'secret' }).success).toBe(true);
  });
});
