import type Database from 'better-sqlite3';
import type { IncidentRun } from '@fleetlight/shared';
import { buildTextPayload, postWebhook } from '../alerts/webhook';
import { getBrand } from '../brand';

export const DEFAULT_PUBLIC_URL = 'http://localhost:3030';

// Base URL used in Slack links: Settings → Alerts, else PUBLIC_URL,
// else localhost on the default port.
export function publicBaseUrl(db: Database.Database): string {
  const row = db.prepare('SELECT dashboard_public_url FROM alert_config WHERE id = 1').get() as { dashboard_public_url: string | null } | undefined;
  return (row?.dashboard_public_url || process.env.PUBLIC_URL || DEFAULT_PUBLIC_URL).replace(/\/+$/, '');
}

export function incidentUrl(base: string, machineId: string, key: string): string {
  return `${base.replace(/\/+$/, '')}/incidents#${encodeURIComponent(`${machineId}:${key}`)}`;
}

export function fixStartedText(machineName: string, run: IncidentRun): string {
  return `🔧 ${getBrand().slack.prefix} ${machineName} · fix "${run.fixId}" started for ${run.incidentKey}${run.requestedBy ? ` (from ${run.requestedBy})` : ''}`;
}

export function fixFinishedText(machineName: string, run: IncidentRun, url: string): string {
  const failedDetail = run.verify && !run.verify.ok && run.verify.details[0] ? ` (${run.verify.details[0]})` : '';
  const outcome = run.status === 'succeeded' ? 'done and verified'
    : run.status === 'verify-failed' ? `ran, but the check failed${failedDetail}`
    : `failed${failedDetail}`;
  const icon = run.status === 'succeeded' ? '✅' : '❌';
  return `${icon} ${getBrand().slack.prefix} ${machineName} · fix "${run.fixId}" for ${run.incidentKey}: ${outcome} · <${url}|open>`;
}

function webhookUrl(db: Database.Database): string | null {
  const row = db.prepare('SELECT webhook_url FROM alert_config WHERE id = 1').get() as { webhook_url: string | null } | undefined;
  return row?.webhook_url ?? null;
}

function machineName(db: Database.Database, machineId: string): string {
  const row = db.prepare('SELECT name FROM machines WHERE id = ?').get(machineId) as { name: string } | undefined;
  return row?.name ?? machineId;
}

export function notifyFixStarted(db: Database.Database, machineId: string, run: IncidentRun): void {
  const url = webhookUrl(db);
  if (url) postWebhook(url, buildTextPayload(fixStartedText(machineName(db, machineId), run))).catch(() => { /* logged inside */ });
}

export function notifyFixFinished(db: Database.Database, machineId: string, run: IncidentRun): void {
  const url = webhookUrl(db);
  if (!url) return;
  const link = incidentUrl(publicBaseUrl(db), machineId, run.incidentKey);
  postWebhook(url, buildTextPayload(fixFinishedText(machineName(db, machineId), run, link))).catch(() => { /* logged inside */ });
}
