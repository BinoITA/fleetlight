'use client';

import Link from 'next/link';
import { useMemo } from 'react';
import clsx from 'clsx';
import type { MachineStatus } from '@fleetlight/shared';
import { usePolling } from '@/lib/hooks';
import type { IncidentRow, IncidentsSnapshot } from '@/lib/incidents/types';
import { BUSY_LIMIT, compactOverview, type AttentionItem, type SiteTiles, type Tile } from '@/lib/fleetView';
import { FLEET_STATE_UI } from '@/lib/fleetStateUi';

// The Overview's machine section for a large fleet (lib/fleetView.ts
// isCompactFleet): a "Needs attention" list, then every other machine as a
// small tile under its site. Smaller fleets keep the machine cards.

async function fetchIncidents(): Promise<IncidentRow[]> {
  const res = await fetch('/api/incidents');
  if (!res.ok) return [];
  const data = (await res.json()) as Partial<IncidentsSnapshot>;
  return Array.isArray(data.incidents) ? data.incidents : [];
}

export default function CompactFleet({ machines }: { machines: MachineStatus[] }) {
  // Open critical incidents rank in the list; only this view needs them.
  const { data: incidents } = usePolling(fetchIncidents, 15_000);
  const view = useMemo(() => compactOverview(machines, incidents ?? []), [machines, incidents]);

  return (
    <div className="grid grid-cols-1 xl:grid-cols-5 gap-3 mb-5 items-start">
      <AttentionCard className="xl:col-span-2" items={view.attention} more={view.moreAttention} total={machines.length} />
      <TilesCard className="xl:col-span-3" sections={view.tiles} total={machines.length} />
    </div>
  );
}

function AttentionCard({ items, more, total, className }: { items: AttentionItem[]; more: number; total: number; className?: string }) {
  const count = items.length + more;
  return (
    <section className={clsx('fl-card', className)} aria-labelledby="fleet-attention-title">
      <div className="flex items-center justify-between mb-2">
        <h2 id="fleet-attention-title" className="fl-label">
          Needs attention {count > 0 && <span className="text-ink-hint">· {count}</span>}
        </h2>
      </div>
      {items.length === 0 ? (
        <div className="flex items-center gap-2 py-1.5 text-body-sm">
          <span className="fl-dot fl-dot-service" aria-hidden />
          <span className="text-ink font-medium">All {total} machines healthy</span>
        </div>
      ) : (
        <ul className="-mx-1.5">
          {items.map(a => (
            <li key={a.machineId}>
              <Link
                href={`/machines/${a.machineId}`}
                data-overview-nav
                aria-label={`${a.name}: ${a.reason}`}
                title={`${a.name}: ${a.reason}`}
                className="flex items-center gap-2 px-1.5 py-1.5 rounded-btn hover:bg-card-active transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ink"
              >
                <span className={clsx('fl-dot', a.severity === 'critical' ? 'fl-dot-err' : 'fl-dot-warn')} aria-hidden />
                <span className="min-w-0 truncate text-body-sm font-medium text-ink">{a.name}</span>
                <span className={clsx('ml-auto pl-2 flex-shrink-0 text-[11px]', a.severity === 'critical' ? 'text-status-err' : 'text-status-warn')}>
                  {a.reason}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {more > 0 && (
        <Link href="/machines" className="inline-block mt-2 text-[11px] text-ink-hint hover:text-ink">
          {more} more need{more === 1 ? 's' : ''} attention →
        </Link>
      )}
    </section>
  );
}

function TilesCard({ sections, total, className }: { sections: SiteTiles[]; total: number; className?: string }) {
  // One site (or none): no heading, as on the machine cards.
  const headings = sections.length > 1;
  return (
    <section className={clsx('fl-card', className)} aria-labelledby="fleet-tiles-title">
      <div className="flex items-center justify-between gap-3 mb-3">
        <h2 id="fleet-tiles-title" className="fl-label">Machines</h2>
        <Link href="/machines" className="text-body-sm text-ink-hint hover:text-ink">View all {total} machines →</Link>
      </div>
      {/* Never empty: a compact fleet has 7+ machines and the attention list shows at most 5. */}
      <div className="space-y-4">
        {sections.map(s => (
          <div key={s.site}>
            {headings && <h3 className="fl-label-hint mb-2">{s.site}</h3>}
            <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,168px),1fr))] gap-2">
              {s.machines.map(t => <li key={t.id} className="min-w-0"><MachineTile tile={t} /></li>)}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}

const pctText = (v: number | null) => (v == null ? 'no data' : `${Math.round(v)}%`);

function MachineTile({ tile }: { tile: Tile }) {
  const ui = FLEET_STATE_UI[tile.state];
  const label = `${tile.name}, ${ui.label.toLowerCase()}, CPU ${pctText(tile.cpu)}, GPU ${tile.gpu == null ? 'none' : pctText(tile.gpu)}`;
  return (
    <Link
      href={`/machines/${tile.id}`}
      data-overview-nav
      aria-label={label}
      title={tile.name}
      className={clsx(
        'block h-full rounded-card border border-border bg-card px-2.5 py-2 hover:bg-card-alt transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ink',
        ui.accent,
      )}
    >
      <div className="flex items-center gap-2 mb-1.5">
        <span className={clsx('fl-dot', ui.dot)} aria-hidden />
        <span className="min-w-0 truncate text-body-sm font-medium text-ink">{tile.name}</span>
      </div>
      {/* A down machine's last numbers are stale: dim them, as the cards do. */}
      <div className={clsx('space-y-1', tile.state === 'down' && 'opacity-30')} aria-hidden>
        <MiniBar label="CPU" value={tile.cpu} />
        <MiniBar label="GPU" value={tile.gpu} />
      </div>
    </Link>
  );
}

function MiniBar({ label, value }: { label: string; value: number | null }) {
  const v = value == null || !Number.isFinite(value) ? null : Math.max(0, Math.min(100, value));
  return (
    <div className="flex items-center gap-2 text-[10px] font-mono tabular-nums leading-none">
      <span className="w-6 flex-shrink-0 text-ink-hint">{label}</span>
      <span className="relative flex-1 h-1 rounded-full bg-card-active overflow-hidden">
        {v != null && (
          <span
            className="absolute inset-y-0 left-0 rounded-full"
            style={{ width: `${v}%`, background: v >= BUSY_LIMIT ? 'var(--chart-negative)' : 'var(--chart-line-primary)' }}
          />
        )}
      </span>
      <span className="w-7 flex-shrink-0 text-right text-ink-label">{v == null ? '—' : `${Math.round(v)}%`}</span>
    </div>
  );
}
