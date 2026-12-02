// packages/dashboard/src/lib/analytics/gatewayErrors.ts

export interface GatewayErrorRow { status: number; error: string | null; }
export interface StatusCount { status: number; count: number; }
export interface ReasonCount { reason: string; count: number; }

// Collapse a raw upstream error string into a stable bucket key: trim, replace
// digit runs with '#' (so per-port/per-id variants merge), and truncate.
export function normalizeErrorReason(error: string | null): string {
  if (!error) return 'unknown';
  const trimmed = error.trim();
  if (!trimmed) return 'unknown';
  const collapsed = trimmed.replace(/\d+/g, '#');
  return collapsed.length > 60 ? collapsed.slice(0, 59) + '…' : collapsed;
}

export function groupErrorsByStatus(rows: GatewayErrorRow[]): StatusCount[] {
  const m = new Map<number, number>();
  for (const r of rows) {
    if (r.status < 400) continue;
    m.set(r.status, (m.get(r.status) ?? 0) + 1);
  }
  return Array.from(m, ([status, count]) => ({ status, count }))
    .sort((a, b) => b.count - a.count);
}

export function groupErrorsByReason(rows: GatewayErrorRow[], topN = 8): ReasonCount[] {
  const m = new Map<string, number>();
  for (const r of rows) {
    if (r.status < 400) continue;
    const reason = normalizeErrorReason(r.error);
    m.set(reason, (m.get(reason) ?? 0) + 1);
  }
  return Array.from(m, ([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, topN);
}
