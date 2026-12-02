'use client';

import clsx from 'clsx';
import { formatTimeAgo } from '@/lib/hooks';
import type { IncidentRunRow } from '@/lib/incidents/types';

const STATUS_CLASS: Record<string, string> = {
  running: 'fl-badge-light',
  succeeded: 'fl-badge-success',
  failed: 'fl-badge-error',
  'verify-failed': 'fl-badge-error',
};

export default function RunList({ runs }: { runs: IncidentRunRow[] }) {
  if (runs.length === 0) return <div className="text-[12px] text-ink-hint italic px-1">No fixes run yet.</div>;
  return (
    <div className="space-y-2">
      {runs.map(r => (
        <details key={r.runId} className="fl-card py-2">
          <summary className="flex items-center gap-2 cursor-pointer select-none text-[12px]">
            <span className={clsx('fl-badge', STATUS_CLASS[r.status] ?? 'fl-badge-light')}>{r.status}</span>
            <span className="text-ink font-medium">{r.machineName ?? r.machineId}</span>
            <span className="font-mono text-ink-label">{r.fixId}</span>
            <span className="font-mono text-ink-hint truncate">{r.incidentKey}</span>
            <span className="ml-auto font-mono text-[10px] text-ink-hint shrink-0">{formatTimeAgo(r.startedAt)}{r.requestedBy ? ` · ${r.requestedBy}` : ''}</span>
          </summary>
          <ol className="mt-2 space-y-1">
            {r.steps.map((s, i) => (
              <li key={i} className="text-[11px]">
                <span className={clsx('font-mono mr-2', s.ok === true ? 'text-status-ok' : s.ok === false ? 'text-status-err' : 'text-ink-hint')}>{s.ok === true ? '✓' : s.ok === false ? '✗' : '…'}</span>
                <span className="font-mono text-ink">{s.command}</span>
                {s.output && <pre className="mt-1 ml-5 text-[10px] font-mono text-ink-hint whitespace-pre-wrap max-h-32 overflow-auto">{s.output}</pre>}
              </li>
            ))}
          </ol>
          {r.verify && <div className={clsx('mt-2 text-[11px]', r.verify.ok ? 'text-status-ok' : 'text-status-err')}>{r.verify.details.join('; ')}</div>}
        </details>
      ))}
    </div>
  );
}
