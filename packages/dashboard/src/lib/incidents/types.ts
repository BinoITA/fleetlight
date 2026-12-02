import type { Incident, IncidentRun } from '@fleetlight/shared';

export interface IncidentRow {
  id: number;
  machineId: string;
  machineName: string | null;
  source: 'agent' | 'dashboard';
  incident: Incident;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
}

export interface IncidentRunRow extends IncidentRun {
  machineId: string;
  machineName: string | null;
}

export interface IncidentsSnapshot {
  incidents: IncidentRow[];
  runs: IncidentRunRow[];
  // machineId → playbooks whose fixes that agent last reported as enabled.
  fixState: Record<string, string[]>;
  publicBaseUrl: string;
}

export interface IncidentSummary { open: number; critical: number }
