'use client';

import Link from 'next/link';
import clsx from 'clsx';
import { usePolling } from '@/lib/hooks';
import type { IncidentSummary } from '@/lib/incidents/types';

const fetchSummary = () => fetch('/api/incidents?summary=1').then(r => (r.ok ? r.json() : { open: 0, critical: 0 }) as Promise<IncidentSummary>);

// Overview: shown only while something is open.
export default function IncidentStrip() {
  const { data } = usePolling(fetchSummary, 15_000);
  if (!data || data.open === 0) return null;
  return (
    <Link href="/incidents" className={clsx('fl-card flex items-center justify-between gap-3 mb-5 py-2.5 hover:bg-card-alt transition-colors', data.critical > 0 ? 'fl-accent-left-err' : 'fl-accent-left-warn')}>
      <span className="flex items-center gap-2">
        <span className={clsx('fl-dot', data.critical > 0 ? 'fl-dot-err' : 'fl-dot-warn')} />
        <span className="text-body-sm font-semibold text-ink">{data.open} open incident{data.open === 1 ? '' : 's'}</span>
        {data.critical > 0 && <span className="text-[11px] font-mono text-status-err">{data.critical} critical</span>}
      </span>
      <span className="text-[11px] text-ink-label">Open Incidents →</span>
    </Link>
  );
}
