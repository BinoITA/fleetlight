import { z } from 'zod';

// Incident playbooks.
// Agents detect known incidents and offer fixed recipes; the dashboard lists
// them, alerts, and a human confirms each fix.
export const INCIDENT_PLAYBOOKS = [
  'pm2-stale-session',
  'zombie',
  'crash-loop',
  'dead-enabled',
  'port-taken',
] as const;
export type IncidentPlaybook = typeof INCIDENT_PLAYBOOKS[number];
export type IncidentSeverity = 'critical' | 'warn' | 'info';

export interface IncidentEvidence { label: string; value: string }

export interface IncidentFix {
  id: string;
  label: string;
  description: string;
  // Display form of what will run. Never contains a password.
  commands: string[];
  // The fix stops or restarts a model server: the dialog runs the busy check first.
  touchesModels: boolean;
  needsPassword: boolean;
  enabled: boolean;
  disabledReason?: string;
}

export interface Incident {
  key: string;
  // A plain string on the wire (see IncidentSchema); one of INCIDENT_PLAYBOOKS
  // for every agent built from this code.
  playbook: string;
  severity: IncidentSeverity;
  title: string;
  summary: string;
  since: string;
  evidence: IncidentEvidence[];
  logTail?: string[];
  ports?: number[];
  fixes: IncidentFix[];
}

export type IncidentRunStatus = 'running' | 'succeeded' | 'failed' | 'verify-failed';

export interface IncidentRunStep {
  label: string;
  command: string;
  ok: boolean | null;
  output?: string;
  durationMs?: number;
}

export interface IncidentRun {
  runId: string;
  incidentKey: string;
  fixId: string;
  requestedBy?: string;
  status: IncidentRunStatus;
  startedAt: string;
  finishedAt?: string;
  steps: IncidentRunStep[];
  verify?: { ok: boolean; details: string[] };
}

export interface IncidentPortBusy {
  port: number;
  backend?: string;
  // Requests in flight; null = this backend can't tell.
  busy: number | null;
  detail: string;
}

export interface IncidentFixRequest {
  incidentKey: string;
  fixId: string;
  password?: string;
  requestedBy?: string;
}

const IncidentFixSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().max(120),
  description: z.string().max(1000),
  commands: z.array(z.string().max(500)).max(10),
  touchesModels: z.boolean(),
  needsPassword: z.boolean(),
  enabled: z.boolean(),
  disabledReason: z.string().max(300).optional(),
});

// playbook is a free string: a newer agent with a playbook this dashboard
// doesn't know must not get its whole metrics push rejected.
export const IncidentSchema = z.object({
  key: z.string().min(1).max(200),
  playbook: z.string().min(1).max(64),
  severity: z.enum(['critical', 'warn', 'info']),
  title: z.string().max(300),
  summary: z.string().max(2000),
  since: z.string(),
  evidence: z.array(z.object({ label: z.string().max(80), value: z.string().max(1000) })).max(40),
  logTail: z.array(z.string().max(400)).max(80).optional(),
  ports: z.array(z.number().int().positive()).max(40).optional(),
  fixes: z.array(IncidentFixSchema).max(10),
});

export const IncidentRunSchema = z.object({
  runId: z.string().min(1).max(64),
  incidentKey: z.string().min(1).max(200),
  fixId: z.string().min(1).max(64),
  requestedBy: z.string().max(100).optional(),
  status: z.enum(['running', 'succeeded', 'failed', 'verify-failed']),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  steps: z.array(z.object({
    label: z.string().max(200),
    command: z.string().max(1000),
    ok: z.boolean().nullable(),
    output: z.string().max(8000).optional(),
    durationMs: z.number().nonnegative().optional(),
  })).max(20),
  verify: z.object({ ok: z.boolean(), details: z.array(z.string().max(500)).max(40) }).optional(),
});

export const IncidentFixRequestSchema = z.object({
  incidentKey: z.string().min(1).max(200),
  fixId: z.string().min(1).max(64),
  // Same guard as ActionRequestSchema: a newline would end sudo's stdin read
  // early and feed the rest to the next command.
  password: z.string().regex(/^[^\n\r]*$/, 'Password cannot contain newlines').max(200).optional(),
  requestedBy: z.string().max(100).optional(),
});
