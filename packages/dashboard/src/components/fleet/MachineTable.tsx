'use client';

import Link from 'next/link';
import { useId, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import type { MachineStatus } from '@fleetlight/shared';
import SiteChip from '@/components/SiteChip';
import { machineAddress } from '@/lib/machineAddress';
import { endpointUrl } from '@/lib/endpointHost';
import { dbTimestampToMs } from '@/lib/chartSeries';
import { FLEET_STATE_UI } from '@/lib/fleetStateUi';
import { formatTimeAgo } from '@/lib/hooks';
import {
  BUSY_LIMIT, DISK_LIMIT, RAM_LIMIT, VRAM_LIMIT, diskPercent, fleetState, ramPercent, vramPercent,
  type SortKey, type TableQuery,
} from '@/lib/fleetView';

// The Machines page's table: one dense row per machine, sortable by every
// column but the sparkline and the actions. Pure presentation: the page owns
// the data, the URL query and the block request (app/machines/page.tsx).

interface Column { key: SortKey | null; label: string; title?: string; /** Label for screen readers only. */ hidden?: boolean }

const COLUMNS: Column[] = [
  { key: 'status', label: 'Status' },
  { key: 'name', label: 'Name' },
  { key: 'site', label: 'Site' },
  { key: 'cpu', label: 'CPU' },
  { key: null, label: 'CPU trend', title: 'CPU over the last 10 minutes' },
  { key: 'gpu', label: 'GPU' },
  { key: 'ram', label: 'RAM' },
  { key: 'vram', label: 'VRAM' },
  { key: 'disk', label: 'Disk' },
  { key: 'models', label: 'Models', title: 'Models running' },
  { key: 'lastSeen', label: 'Last seen', title: 'Time of the latest metrics' },
  { key: null, label: 'Actions', hidden: true },
];

function stateTitle(m: MachineStatus): string {
  switch (m.subStatus) {
    case 'lagging': return 'Metrics are late (no push for 15 s or more)';
    // The heartbeat is the metrics push, so neither state says the agent is alive.
    case 'silent': return 'No metrics for 30 s to 2 minutes';
    case 'down': return 'No metrics for 2 minutes or more';
    default: return m.status === 'online' ? 'Reporting' : 'Offline';
  }
}

export interface MachineTableProps {
  /** The rows to show, already filtered and sorted. */
  rows: MachineStatus[];
  /** Every machine, for the agent-version drift check. */
  all: MachineStatus[];
  query: Pick<TableQuery, 'sort' | 'dir'>;
  onSort: (key: SortKey) => void;
  /** CPU samples per machine id, oldest first. */
  history: Map<string, number[]>;
  /** Models running per machine, or null while /api/models loads. */
  runningModels: (machineId: string) => number | null;
  onBlock: (m: MachineStatus) => Promise<void>;
  /** Shown in the body when there are no rows. */
  empty: ReactNode;
  loading: boolean;
}

export default function MachineTable({ rows, all, query, onSort, history, runningModels, onBlock, empty, loading }: MachineTableProps) {
  const [confirming, setConfirming] = useState<string | null>(null);
  const [working, setWorking] = useState<string | null>(null);
  const newestCode = newestCodeMtime(all);
  const now = Date.now();

  const block = async (m: MachineStatus) => {
    setWorking(m.id);
    try { await onBlock(m); } finally { setWorking(null); setConfirming(null); }
  };

  return (
    // relative: the screen-reader-only labels (position: absolute) stay inside
    // the scrolling card instead of widening the page.
    <div className="fl-card p-0 overflow-x-auto relative">
      <table className="fl-table min-w-[980px]">
        <caption className="sr-only">Machines. Column headers sort the table.</caption>
        <thead>
          <tr>
            {COLUMNS.map(c => (
              <SortHeader key={c.label} column={c} query={query} onSort={onSort} />
            ))}
          </tr>
        </thead>
        <tbody>
          {loading ? (
            <tr><td colSpan={COLUMNS.length} className="text-center py-10 text-ink-hint">Loading machines…</td></tr>
          ) : rows.length === 0 ? (
            <tr><td colSpan={COLUMNS.length} className="py-10">{empty}</td></tr>
          ) : rows.map(m => {
            const state = fleetState(m);
            const ui = FLEET_STATE_UI[state];
            const lm = m.latestMetrics;
            const stale = state === 'down';
            const running = runningModels(m.id);
            const seenAt = dbTimestampToMs(m.lastSeen);
            const backends = [...new Set(m.backends.map(b => b.type))].join(', ');
            return (
              <tr key={m.id} className={ui.row}>
                <td className="whitespace-nowrap" title={stateTitle(m)}>
                  <span className="inline-flex items-center gap-1.5">
                    <span className={clsx('fl-dot', ui.dot)} aria-hidden />
                    <span className={clsx('font-medium', ui.text)}>{ui.label}</span>
                  </span>
                </td>
                <NameCell machine={m} codeStale={isCodeStale(m, newestCode)} now={now} />
                <td>{m.site?.trim() ? <SiteChip site={m.site} /> : <Dash />}</td>
                <td className={clsx(stale && 'opacity-40')}>
                  <Meter value={lm?.cpuPercent ?? null} limit={BUSY_LIMIT} none="No metrics yet" />
                </td>
                <td className={clsx(stale && 'opacity-40')}>
                  <Sparkline values={history.get(m.id) ?? []} limit={BUSY_LIMIT} />
                </td>
                <td className={clsx(stale && 'opacity-40')}>
                  <Meter value={lm ? lm.gpuPercent ?? null : null} limit={BUSY_LIMIT} none={lm ? 'No GPU reported' : 'No metrics yet'} />
                </td>
                <td className={clsx(stale && 'opacity-40')}>
                  <Meter value={ramPercent(lm)} limit={RAM_LIMIT} detail={lm ? gb(lm.ramUsedGb, lm.ramTotalGb, 'RAM') : undefined} none="No metrics yet" />
                </td>
                <td className={clsx(stale && 'opacity-40')}>
                  <Meter
                    value={vramPercent(lm)}
                    limit={VRAM_LIMIT}
                    detail={lm?.gpuMemUsedGb != null && lm.gpuMemTotalGb != null ? gb(lm.gpuMemUsedGb, lm.gpuMemTotalGb, 'VRAM') : undefined}
                    none={lm ? 'No dedicated GPU memory reported' : 'No metrics yet'}
                  />
                </td>
                <td className={clsx(stale && 'opacity-40')}>
                  <Meter
                    value={diskPercent(lm)}
                    limit={DISK_LIMIT}
                    detail={lm?.diskUsedGb != null && lm.diskTotalGb != null ? gb(lm.diskUsedGb, lm.diskTotalGb, 'disk') : undefined}
                    none={lm ? 'No disk figures reported' : 'No metrics yet'}
                  />
                </td>
                <td className="whitespace-nowrap" title={backends ? `Backends: ${backends}` : 'No model server found'}>
                  <span className={clsx('font-mono tabular-nums font-semibold', running === 0 && 'text-ink-hint')}>{running ?? '…'}</span>
                  {backends && <span className="ml-1.5 text-[10px] text-ink-hint">{backends}</span>}
                </td>
                <td className="whitespace-nowrap font-mono tabular-nums text-body-sm text-ink-label" title={seenAt != null ? new Date(seenAt).toLocaleString() : 'No metrics yet'}>
                  {m.lastSeen && seenAt != null ? formatTimeAgo(m.lastSeen) : <Dash />}
                </td>
                <td className="text-right whitespace-nowrap">
                  {confirming === m.id ? (
                    <span className="inline-flex items-center gap-1 text-[10px]">
                      <button
                        type="button"
                        onClick={() => block(m)}
                        disabled={working === m.id}
                        aria-label={`Confirm: block ${m.name}`}
                        className="px-2 py-0.5 rounded-btn bg-status-err text-card font-mono uppercase tracking-wider disabled:opacity-50"
                      >
                        {working === m.id ? '…' : 'Confirm'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirming(null)}
                        className="px-2 py-0.5 rounded-btn text-ink-hint hover:text-ink font-mono uppercase tracking-wider"
                      >
                        Cancel
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirming(m.id)}
                      aria-label={`Block ${m.name}`}
                      title="Delete this machine and reject any future registration with the same id/hostname"
                      className="text-[10px] text-ink-hint hover:text-status-err font-mono uppercase tracking-wider transition-colors px-2 py-0.5 rounded-btn focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
                    >
                      Block
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function SortHeader({ column, query, onSort }: { column: Column; query: Pick<TableQuery, 'sort' | 'dir'>; onSort: (key: SortKey) => void }) {
  if (column.hidden) return <th><span className="sr-only">{column.label}</span></th>;
  if (!column.key) return <th className="whitespace-nowrap" title={column.title}>{column.label}</th>;
  const key = column.key;
  const active = query.sort === key;
  return (
    <th className="whitespace-nowrap" aria-sort={active ? (query.dir === 'asc' ? 'ascending' : 'descending') : undefined}>
      <button
        type="button"
        onClick={() => onSort(key)}
        title={column.title ? `${column.title}: sort` : `Sort by ${column.label.toLowerCase()}`}
        className={clsx(
          'group inline-flex items-center gap-1 uppercase tracking-[0.8px] rounded-sm -mx-1 px-1 hover:text-ink transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ink',
          active && 'text-ink',
        )}
      >
        {column.label}
        <svg aria-hidden viewBox="0 0 8 10" className={clsx('w-2 h-2.5', active ? 'opacity-100' : 'opacity-0 group-hover:opacity-50')}>
          {active && query.dir === 'desc'
            ? <path d="M4 9 L1 5 H7 Z" fill="currentColor" />
            : active
              ? <path d="M4 1 L1 5 H7 Z" fill="currentColor" />
              : <path d="M4 0.5 L1.5 4 H6.5 Z M4 9.5 L1.5 6 H6.5 Z" fill="currentColor" />}
        </svg>
      </button>
    </th>
  );
}

// Uptime: a recent boot gets warn styling. An unplanned reboot is easy to
// miss, and "everything green but rebooted 20 minutes ago" is the window where
// login-dependent services may still be missing.
const RECENT_BOOT_MS = 60 * 60 * 1000;

function uptimeLabel(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

function NameCell({ machine: m, codeStale, now }: { machine: MachineStatus; codeStale: boolean; now: number }) {
  const { address, vpnIp, note } = machineAddress(m);
  const bootAt = dbTimestampToMs(m.bootAt);
  const up = bootAt != null && now >= bootAt ? now - bootAt : null;
  return (
    <td className="min-w-[150px]">
      <div className="flex items-center gap-2 min-w-0">
        <Link href={`/machines/${encodeURIComponent(m.id)}`} className="truncate text-ink font-medium hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-ink rounded-sm">
          {m.name}
        </Link>
        {codeStale && (
          <span
            className="fl-badge shrink-0 bg-status-warn-bg text-status-warn"
            title={`Agent code from ${new Date(m.codeMtime!).toLocaleString()}, older than the fleet's newest deploy. An update to this host may have failed; redeploy the agent on ${m.id}.`}
          >
            outdated agent
          </span>
        )}
      </div>
      <div className="mt-0.5 flex items-center gap-1.5 text-[10px] font-mono tabular-nums text-ink-hint whitespace-nowrap">
        <span title={`Agent registered as ${endpointUrl(m.ip, m.port)}`}>{address ?? note}</span>
        {vpnIp && <span className="text-status-info" title="VPN address">vpn {vpnIp}</span>}
        {up != null && (
          up < RECENT_BOOT_MS ? (
            <span className="text-status-warn" title={`Booted ${new Date(bootAt!).toLocaleString()}: recently rebooted, so login-dependent services may still be recovering`}>
              · ↻ {uptimeLabel(up)}
            </span>
          ) : (
            <span title={`Booted ${new Date(bootAt!).toLocaleString()}`}>· up {uptimeLabel(up)}</span>
          )
        )}
      </div>
    </td>
  );
}

// A machine is "outdated" when its agent's code is older than the fleet's
// newest by more than a deploy's slack: a rollout reached some hosts but not
// this one. Offline machines are left out: "down" already tells the story.
const DRIFT_SLACK_MS = 10 * 60 * 1000;

function newestCodeMtime(all: MachineStatus[]): number | null {
  let newest: number | null = null;
  for (const m of all) {
    if (m.status !== 'online') continue;
    const t = dbTimestampToMs(m.codeMtime);
    if (t != null && (newest == null || t > newest)) newest = t;
  }
  return newest;
}

function isCodeStale(m: MachineStatus, newest: number | null): boolean {
  if (m.status !== 'online' || newest == null) return false;
  const t = dbTimestampToMs(m.codeMtime);
  return t != null && newest - t > DRIFT_SLACK_MS;
}

const Dash = ({ title }: { title?: string }) => <span className="text-ink-hint" title={title}>—</span>;

const gb = (used: number, total: number, what: string) => `${used.toFixed(used < 10 ? 1 : 0)} of ${total.toFixed(0)} GB ${what}`;

/** A percentage as a small bar and a number; red at or above `limit`; "—" when unknown. */
function Meter({ value, limit, detail, none }: { value: number | null; limit: number; detail?: string; none: string }) {
  if (value == null || !Number.isFinite(value)) return <Dash title={none} />;
  const v = Math.max(0, Math.min(100, value));
  const hot = v >= limit;
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap" title={detail}>
      <span className="relative w-6 h-1 rounded-full bg-card-active overflow-hidden" aria-hidden>
        <span
          className="absolute inset-y-0 left-0 rounded-full"
          style={{ width: `${v}%`, background: hot ? 'var(--chart-negative)' : 'var(--chart-line-primary)' }}
        />
      </span>
      <span className={clsx('w-7 text-right font-mono tabular-nums text-[11px]', hot ? 'text-status-err font-semibold' : 'text-ink')}>
        {Math.round(v)}%
      </span>
    </span>
  );
}

/** CPU history as a small area line on a fixed 0-100 scale, like the Overview cards. */
function Sparkline({ values, limit, width = 64, height = 20 }: { values: number[]; limit: number; width?: number; height?: number }) {
  const gradientId = `spark${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  if (values.length < 2) return <Dash title="Not enough samples yet" />;
  const pad = 2;
  const n = values.length;
  const x = (i: number) => pad + (i * (width - 2 * pad)) / (n - 1);
  const y = (v: number) => pad + (1 - Math.max(0, Math.min(100, v)) / 100) * (height - 2 * pad);
  const line = values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
  const area = `${line}L${x(n - 1).toFixed(1)},${height}L${x(0).toFixed(1)},${height}Z`;
  const last = values[n - 1];
  const color = last >= limit ? 'var(--chart-negative)' : 'var(--chart-line-primary)';
  const lo = Math.round(Math.min(...values)), hi = Math.round(Math.max(...values));
  return (
    <span className="block" title={`CPU over the last 10 minutes: ${lo === hi ? `${lo}%` : `${lo} to ${hi}%`}`}>
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="block overflow-visible" aria-hidden>
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor={color} stopOpacity="0.3" />
            <stop offset="1" stopColor={color} stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={area} fill={`url(#${gradientId})`} />
        <path d={line} fill="none" stroke={color} strokeWidth="1.25" strokeLinejoin="round" strokeLinecap="round" />
        <circle cx={x(n - 1)} cy={y(last)} r="1.75" fill={color} />
      </svg>
    </span>
  );
}
