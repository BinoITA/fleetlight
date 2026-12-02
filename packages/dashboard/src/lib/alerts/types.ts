// Shared types for the alerting subsystem. Kept here (not @fleetlight/shared)
// because alerting is dashboard-internal — agents don't see these.

export type AlertKind =
  | 'machine_offline'
  | 'endpoint_missing'
  | 'litellm_gateway'
  | 'cpu'
  | 'gpu'
  | 'gpu_temp'
  | 'ram'
  | 'disk'
  | 'incident';

export type AlertComparison = 'gte' | 'lte';

export type AlertSeverity = 'critical' | 'warn' | 'info';

export interface AlertRule {
  id: number;
  kind: AlertKind;
  threshold: number | null;
  comparison: AlertComparison | null;
  sustainedSeconds: number;
  enabled: boolean;
  updatedAt: string;
}

// Display severity is derived from kind, not stored in the DB.
export const RULE_SEVERITY: Record<AlertKind, AlertSeverity> = {
  machine_offline: 'critical',
  endpoint_missing: 'critical',
  litellm_gateway: 'critical',
  cpu: 'warn',
  gpu: 'warn',
  gpu_temp: 'warn',
  ram: 'warn',
  disk: 'warn',
  incident: 'critical',
};

export interface AlertState {
  id: number;
  ruleId: number;
  ruleKind: AlertKind;
  machineId: string | null;
  machineName: string | null;
  context: Record<string, unknown> | null;
  firedAt: string;
  severity: AlertSeverity;
  // Human-friendly message rendered server-side so panel + webhook agree.
  message: string;
}

export interface AlertConfig {
  webhookUrl: string | null;
  webhookResolveEnabled: boolean;
  panelShowResolvedSeconds: number;
  dashboardPublicUrl: string | null;
}

// What GET /api/alerts returns: the webhook URL is a bearer secret, so the
// browser only learns whether one is set and a short hint (webhookConfig.ts).
export interface PublicAlertConfig extends Omit<AlertConfig, 'webhookUrl'> {
  hasWebhook: boolean;
  webhookHint: string | null;
}

export interface AlertsSnapshot {
  active: AlertState[];
  rules: AlertRule[];
  config: PublicAlertConfig;
}
