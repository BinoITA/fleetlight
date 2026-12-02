// Webhook delivery. Slack-incoming-webhook-compatible payload (also accepted
// by Discord webhooks, which read `content`/`username`). Best-effort: we POST
// once with a 5s timeout and don't retry.

import type { AlertKind, AlertSeverity, AlertState } from './types';
import { getBrand } from '../brand';

interface WebhookField {
  title: string;
  value: string;
  short?: boolean;
}

interface WebhookAttachment {
  color: 'danger' | 'warning' | 'good' | string;
  fields: WebhookField[];
}

export interface WebhookPayload {
  text: string;
  content?: string; // Discord
  username?: string;
  icon_url?: string; // Slack; Discord calls it avatar_url
  avatar_url?: string;
  attachments: WebhookAttachment[];
}

const SEVERITY_TO_COLOR: Record<AlertSeverity, 'danger' | 'warning' | 'good'> = {
  critical: 'danger',
  warn: 'warning',
  info: 'good',
};

const SEVERITY_TO_EMOJI: Record<AlertSeverity, string> = {
  critical: '🔴',
  warn: '🟠',
  info: '🔵',
};

export type WebhookEdge = 'fire' | 'resolve';

// Sender name and icon for every message, from the brand.
function sender(): Pick<WebhookPayload, 'username' | 'icon_url' | 'avatar_url'> {
  const { username, iconUrl } = getBrand().slack;
  return { username, ...(iconUrl ? { icon_url: iconUrl, avatar_url: iconUrl } : {}) };
}

export function buildPayload(edge: WebhookEdge, alert: AlertState): WebhookPayload {
  const emoji = edge === 'resolve' ? '🟢' : SEVERITY_TO_EMOJI[alert.severity];
  const verb = edge === 'resolve' ? 'resolved' : 'fired';
  const text = `${emoji} ${getBrand().slack.prefix} ${alert.machineName ?? 'unknown'} · ${alert.message} (${verb})${typeof alert.context?.url === 'string' ? ` · <${alert.context.url}|open>` : ''}`;

  const fields: WebhookField[] = [
    { title: 'machine', value: alert.machineName ?? '—', short: true },
    { title: 'rule', value: ruleSummary(alert.ruleKind, alert.context), short: true },
    { title: 'fired_at', value: alert.firedAt, short: true },
    { title: 'state', value: edge, short: true },
  ];
  const url = typeof alert.context?.url === 'string' ? alert.context.url : null;
  if (url) fields.push({ title: 'open', value: `<${url}|Open in dashboard>`, short: false });

  return {
    text,
    content: text, // Discord uses `content`, not `text`. Sending both is harmless.
    ...sender(),
    attachments: [
      {
        color: edge === 'resolve' ? 'good' : SEVERITY_TO_COLOR[alert.severity],
        fields,
      },
    ],
  };
}

function ruleSummary(kind: AlertKind, context: Record<string, unknown> | null): string {
  switch (kind) {
    case 'machine_offline': return 'machine_offline';
    case 'cpu': case 'gpu': case 'ram': case 'disk':
      return `${kind} ≥ ${context?.threshold ?? '?'}%`;
    case 'gpu_temp':
      return `gpu_temp ≥ ${context?.threshold ?? '?'}°C`;
    case 'incident': return `incident · ${context?.incidentKey ?? '?'}`;
    default: return kind;
  }
}

export async function postWebhook(url: string, payload: WebhookPayload): Promise<void> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 5000);
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
  } catch (err) {
    console.warn('[alerts/webhook] delivery failed:', (err as Error).message);
  } finally {
    clearTimeout(t);
  }
}

// Plain notices (fix started / finished) that aren't alerts.
export function buildTextPayload(text: string): WebhookPayload {
  return { text, content: text, ...sender(), attachments: [] };
}
