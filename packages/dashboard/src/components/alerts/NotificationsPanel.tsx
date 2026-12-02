'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import clsx from 'clsx';
import { useAlerts } from './AlertsContext';
import { formatTimeAgo } from '@/lib/hooks';
import type { AlertState } from '@/lib/alerts/types';

interface ResolvedRow {
  id: number;
  kind: string;        // 'alert.fire' | 'alert.resolve'
  target: string | null;
  machineName: string | null;
  payload: { rule?: string; message?: string; context?: Record<string, unknown> } | null;
  createdAt: string;
}

// Right-side slide-over showing currently-active alerts grouped by machine,
// plus a small "Recent (resolved)" log pulled from the events table.
export default function NotificationsPanel() {
  const { active, open, setOpen } = useAlerts();
  const [resolved, setResolved] = useState<ResolvedRow[]>([]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    fetch('/api/events?kind=alert&limit=20')
      .then(r => r.ok ? r.json() : [])
      .then(data => {
        if (cancelled) return;
        const events = (data as Array<{ id: number; kind: string; target: string | null; machineName: string | null; payload: unknown; createdAt: string }>)
          .filter(e => e.kind === 'alert.resolve')
          .slice(0, 10)
          .map(e => ({
            id: e.id,
            kind: e.kind,
            target: e.target,
            machineName: e.machineName,
            payload: (e.payload && typeof e.payload === 'object') ? e.payload as ResolvedRow['payload'] : null,
            createdAt: e.createdAt,
          }));
        setResolved(events);
      })
      .catch(() => { /* ignore */ });
    return () => { cancelled = true; };
  }, [open]);

  if (!open) return null;

  // Group active alerts by machine.
  const byMachine = new Map<string, AlertState[]>();
  const noMachine: AlertState[] = [];
  for (const a of active) {
    const key = a.machineName ?? '';
    if (!key) noMachine.push(a);
    else {
      const arr = byMachine.get(key) ?? [];
      arr.push(a);
      byMachine.set(key, arr);
    }
  }

  return (
    <>
      <div className="fixed inset-0 bg-black/40 z-40" onClick={() => setOpen(false)} />
      <div className="fixed top-0 right-0 h-screen w-[420px] z-50 flex flex-col bg-card border-l border-border shadow-2xl animate-slide-in">
        <div className="flex items-center justify-between px-4 py-3 border-b border-border">
          <div className="flex items-center gap-2">
            <span className={clsx('led', active.length === 0 ? 'led-off' : active.some(a => a.severity === 'critical') ? '' : '')} style={{ background: active.length === 0 ? undefined : active.some(a => a.severity === 'critical') ? '#B91C1C' : '#d97706' }} />
            <span className="font-semibold text-sm">Notifications</span>
            <span className="text-[10px] font-mono text-ink-hint">
              {active.length} active
            </span>
          </div>
          <button onClick={() => setOpen(false)} className="text-ink-hint hover:text-ink text-sm">✕</button>
        </div>

        <div className="flex-1 overflow-auto">
          <section className="p-3">
            <div className="fl-label mb-2">Active</div>
            {active.length === 0 ? (
              <div className="text-ink-hint text-[12px] italic px-2 py-3">All clear.</div>
            ) : (
              <div className="space-y-2">
                {Array.from(byMachine.entries()).map(([machine, list]) => (
                  <MachineGroup key={machine} machine={machine} list={list} />
                ))}
                {noMachine.length > 0 && <MachineGroup machine="—" list={noMachine} />}
              </div>
            )}
          </section>

          <section className="p-3 border-t border-border-light">
            <div className="fl-label mb-2">Recent (resolved)</div>
            {resolved.length === 0 ? (
              <div className="text-ink-hint text-[12px] italic px-2 py-3">Nothing recent.</div>
            ) : (
              <div className="space-y-1">
                {resolved.map(r => (
                  <div key={r.id} className="flex items-center gap-2 text-[11px] py-1 opacity-70">
                    <span className="led led-off" style={{ background: '#16a34a' }} />
                    <span className="font-mono text-ink-label flex-1 truncate">
                      {r.payload?.rule ?? '?'} · {r.machineName ?? '—'}
                    </span>
                    <span className="font-mono text-ink-hint text-[10px]">{formatTimeAgo(r.createdAt)}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </>
  );
}

function MachineGroup({ machine, list }: { machine: string; list: AlertState[] }) {
  return (
    <div className="rounded-btn border border-border bg-card-alt overflow-hidden">
      <div className="px-3 py-1.5 border-b border-border-light flex items-center gap-2">
        <span className="text-[11px] font-semibold text-ink">{machine}</span>
        <span className="text-[10px] font-mono text-ink-hint">{list.length}</span>
      </div>
      {list.map(a => (
        <div key={a.id} className="flex items-start gap-2 px-3 py-2 border-t border-border/30 first:border-t-0">
          <span
            className="led mt-1.5"
            style={{ background: a.severity === 'critical' ? '#B91C1C' : '#d97706' }}
          />
          <div className="flex-1 min-w-0">
            {a.ruleKind === 'incident' && typeof a.context?.incidentKey === 'string' ? (
              <Link href={`/incidents#${encodeURIComponent(`${a.machineId}:${a.context.incidentKey}`)}`} className="text-[12px] text-ink leading-tight hover:underline">{a.message}</Link>
            ) : (
              <div className="text-[12px] text-ink leading-tight">{a.message}</div>
            )}
            <div className="text-[10px] font-mono text-ink-hint mt-0.5">
              {a.ruleKind} · fired {formatTimeAgo(a.firedAt)}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
