'use client';

import { useEffect, useMemo, useState } from 'react';
import type { IncidentFix } from '@fleetlight/shared';
import { usePolling } from '@/lib/hooks';
import EmptyState from '@/components/EmptyState';
import IncidentCard from '@/components/incidents/IncidentCard';
import FixDialog from '@/components/incidents/FixDialog';
import RunList from '@/components/incidents/RunList';
import type { IncidentRow, IncidentsSnapshot } from '@/lib/incidents/types';

const STALE_MS = 2 * 60_000;
const fetchSnapshot = () => fetch('/api/incidents', { cache: 'no-store' }).then(r => r.json() as Promise<IncidentsSnapshot>);

export default function IncidentsPage() {
  const { data, refresh } = usePolling(fetchSnapshot, 5_000);
  const [dialog, setDialog] = useState<{ row: IncidentRow; fix: IncidentFix } | null>(null);

  // Slack links land on #<machineId>:<key>; scroll once the cards exist.
  useEffect(() => {
    if (!data || typeof window === 'undefined' || !window.location.hash) return;
    document.getElementById(decodeURIComponent(window.location.hash.slice(1)))?.scrollIntoView({ block: 'start' });
  }, [data]);

  const open = useMemo(() => (data?.incidents ?? []).filter(r => r.resolvedAt == null), [data]);
  const resolved = useMemo(() => (data?.incidents ?? []).filter(r => r.resolvedAt != null), [data]);
  const byMachine = useMemo(() => {
    const m = new Map<string, IncidentRow[]>();
    for (const r of open) m.set(r.machineId, [...(m.get(r.machineId) ?? []), r]);
    const order = { critical: 0, warn: 1, info: 2 } as const;
    for (const list of m.values()) list.sort((a, b) => order[a.incident.severity] - order[b.incident.severity]);
    return [...m.entries()];
  }, [open]);
  const now = Date.now();

  return (
    <div className="max-w-[1100px]">
      <div className="mb-5">
        <h1 className="text-page-title text-ink">Incidents</h1>
        <p className="text-ink-label text-sm mt-1">Known problems the agents recognise, with the evidence and a fix you confirm. Nothing runs by itself.</p>
      </div>

      {!data ? (
        <div className="space-y-2">{[1, 2].map(i => <div key={i} className="fl-skeleton h-24 w-full" />)}</div>
      ) : byMachine.length === 0 ? (
        <div className="fl-card"><EmptyState title="All clear: no open incidents." hint="Agents scan every 30 s; zombie checks follow LiteLLM's health probe." /></div>
      ) : (
        <div className="space-y-6">
          {byMachine.map(([machineId, rows]) => {
            const fixes = data.fixState[machineId];
            const observe = !fixes || fixes.length === 0;
            return (
              <section key={machineId}>
                <div className="flex items-center gap-2 mb-2">
                  <span className="fl-label">{rows[0].machineName ?? machineId}</span>
                  {observe && <span className="fl-badge fl-badge-light" title="incidentFixes is empty in the agent config file on this machine (FLEETLIGHT_AGENT_CONFIG, default ~/.config/fleetlight/agent.json)">observe mode</span>}
                </div>
                <div className="space-y-3">
                  {rows.map(row => (
                    <IncidentCard
                      key={row.id}
                      row={row}
                      stale={now - Date.parse(row.lastSeenAt) > STALE_MS}
                      onFix={fix => setDialog({ row, fix })}
                    />
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}

      <section className="mt-8">
        <div className="fl-label mb-2">Fix runs</div>
        <RunList runs={data?.runs ?? []} />
      </section>

      {resolved.length > 0 && (
        <section className="mt-8">
          <div className="fl-label mb-2">Resolved in the last 24 h</div>
          <div className="space-y-2">
            {resolved.map(row => <IncidentCard key={row.id} row={row} stale={false} onFix={() => {}} />)}
          </div>
        </section>
      )}

      {dialog && (
        <FixDialog
          machineId={dialog.row.machineId}
          machineName={dialog.row.machineName ?? dialog.row.machineId}
          incident={dialog.row.incident}
          fix={dialog.fix}
          onClose={() => setDialog(null)}
          onDone={() => { void refresh(); }}
        />
      )}
    </div>
  );
}
