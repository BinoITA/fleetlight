'use client';

import clsx from 'clsx';
import type { IncidentFix } from '@fleetlight/shared';
import { formatTimeAgo } from '@/lib/hooks';
import type { IncidentRow } from '@/lib/incidents/types';

const SEVERITY = {
  critical: { label: 'critical', badge: 'fl-badge-error', accent: 'fl-accent-left-err' },
  warn: { label: 'warning', badge: 'bg-status-warn-bg text-status-warn', accent: 'fl-accent-left-warn' },
  info: { label: 'info', badge: 'fl-badge-light', accent: '' },
} as const;

export default function IncidentCard({ row, stale, onFix }: {
  row: IncidentRow;
  stale: boolean;
  onFix: (fix: IncidentFix) => void;
}) {
  const inc = row.incident;
  const sev = SEVERITY[inc.severity] ?? SEVERITY.info;
  const resolved = row.resolvedAt != null;
  return (
    <div id={`${row.machineId}:${inc.key}`} className={clsx('fl-card scroll-mt-6', !resolved && sev.accent, resolved && 'opacity-60')}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 mb-1">
            <span className={clsx('fl-badge', sev.badge)}>{sev.label}</span>
            <span className="text-[10px] font-mono text-ink-hint">{inc.playbook}</span>
            {row.source === 'dashboard' && <span className="text-[10px] font-mono text-ink-hint">via LiteLLM</span>}
          </div>
          <div className="text-[14px] font-semibold text-ink leading-snug">{inc.title}</div>
          <div className="text-[12px] text-ink-label mt-1">{inc.summary}</div>
        </div>
        <div className="text-right shrink-0 text-[10px] font-mono text-ink-hint leading-relaxed">
          <div>since {formatTimeAgo(inc.since)}</div>
          {resolved
            ? <div>resolved {formatTimeAgo(row.resolvedAt as string)}</div>
            : <div className={clsx(stale && 'text-status-warn')}>seen {formatTimeAgo(row.lastSeenAt)}{stale ? ' (stale)' : ''}</div>}
        </div>
      </div>

      {inc.evidence.length > 0 && (
        <dl className="grid grid-cols-[minmax(120px,auto)_1fr] gap-x-4 gap-y-0.5 mt-3 text-[11px]">
          {inc.evidence.map((e, i) => (
            <div key={i} className="contents">
              <dt className="text-ink-hint">{e.label}</dt>
              <dd className="font-mono text-ink break-all">{e.value}</dd>
            </div>
          ))}
        </dl>
      )}

      {inc.logTail && inc.logTail.length > 0 && (
        <details className="mt-3">
          <summary className="text-[11px] text-ink-label cursor-pointer select-none">Log tail ({inc.logTail.length} lines)</summary>
          <pre className="mt-2 p-2 rounded-btn bg-card-alt border border-border-light text-[10px] font-mono text-ink-label overflow-x-auto max-h-64 whitespace-pre">{inc.logTail.join('\n')}</pre>
        </details>
      )}

      {!resolved && inc.fixes.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 mt-3 pt-3 border-t border-border-light">
          {inc.fixes.map(f => (
            <button
              key={f.id}
              onClick={() => onFix(f)}
              disabled={!f.enabled || stale}
              title={!f.enabled ? f.disabledReason : stale ? 'The agent has not re-reported this incident recently' : f.description}
              className={clsx('fl-btn text-[11px] disabled:opacity-40 disabled:cursor-not-allowed', f.id.startsWith('restart') ? 'fl-btn-primary' : 'fl-btn-secondary')}
            >
              {f.label}{f.needsPassword ? ' 🔒' : ''}
            </button>
          ))}
          {inc.fixes.every(f => !f.enabled) && inc.fixes[0]?.disabledReason && (
            <span className="text-[10px] text-ink-hint">{inc.fixes[0].disabledReason}</span>
          )}
        </div>
      )}
    </div>
  );
}
