'use client';

import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import clsx from 'clsx';
import type { MachineStatus, ModelWithMachine } from '@fleetlight/shared';
import { usePolling } from '@/lib/hooks';
import { compareMachines } from '@/lib/machineOrder';
import { modelCountsByMachine } from '@/lib/modelCounts';
import { useToast } from '@/components/Toast';
import MachineTable from '@/components/fleet/MachineTable';
import { FLEET_STATE_UI } from '@/lib/fleetStateUi';
import {
  FLEET_STATES, countByState, cpuHistory, hasTableFilters, parseTableQuery, sortAndFilterMachines,
  tableFilterOptions, tableQueryString, toggleSort,
  type FleetState, type LoadChartRow, type SortKey, type TableQuery,
} from '@/lib/fleetView';

// The Machines page: every machine in one dense, sortable table. The filters
// and the sort live in the URL (?status=&site=&backend=&q=&sort=&dir=, read
// by lib/fleetView.ts parseTableQuery), so the sidebar's status summary can
// link straight to "/machines?status=down" and a filtered view can be shared.

async function fetchMachines(): Promise<MachineStatus[]> {
  const res = await fetch('/api/machines');
  const list: MachineStatus[] = res.ok ? await res.json() : [];
  // By name, then id (lib/machineOrder.ts): the order equal sort keys keep.
  return list.sort(compareMachines);
}

async function fetchModels(): Promise<ModelWithMachine[]> {
  const res = await fetch('/api/models');
  return res.ok ? res.json() : [];
}

/** The sparklines' window: the span the Overview's cards and System Load show. */
const HISTORY_MINUTES = 10;

async function fetchHistory(): Promise<LoadChartRow[]> {
  const res = await fetch(`/api/metrics/recent?minutes=${HISTORY_MINUTES}`);
  if (!res.ok) return [];
  const rows = await res.json();
  return Array.isArray(rows) ? rows : [];
}

export default function MachinesPage() {
  // useSearchParams needs a Suspense boundary for the static build.
  return (
    <Suspense fallback={<MachinesShell><p className="text-ink-hint">Loading machines…</p></MachinesShell>}>
      <MachinesView />
    </Suspense>
  );
}

function MachinesShell({ children }: { children: ReactNode }) {
  return (
    <div className="max-w-[1400px]">
      <h1 className="text-page-title text-ink mb-4">Machines</h1>
      {children}
    </div>
  );
}

function MachinesView() {
  const { data: machines, loading, refresh } = usePolling(fetchMachines, 5_000);
  const { data: models } = usePolling(fetchModels, 10_000);
  const { data: historyRows } = usePolling(fetchHistory, 15_000);
  const toast = useToast();

  // ---- the URL query ----
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const query = useMemo(() => parseTableQuery(searchParams), [searchParams]);
  const queryRef = useRef(query);
  queryRef.current = query;
  const setQuery = useCallback((next: TableQuery) => {
    const qs = tableQueryString(next);
    // Next's router: a client-side navigation, no reload; replace keeps the
    // back button for leaving the page rather than undoing each filter.
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  }, [router, pathname]);
  const update = useCallback((patch: Partial<TableQuery>) => setQuery({ ...queryRef.current, ...patch }), [setQuery]);

  // The search box types into local state and reaches the URL after a pause,
  // so each keystroke is not a navigation. A change from outside (a sidebar
  // link, "Clear filters") replaces the box's text.
  const [text, setText] = useState(query.q ?? '');
  const sentQ = useRef(query.q ?? '');
  useEffect(() => {
    const q = query.q ?? '';
    if (q !== sentQ.current) { sentQ.current = q; setText(q); }
  }, [query.q]);
  useEffect(() => {
    const q = text.trim();
    if (q === (queryRef.current.q ?? '')) return;
    const t = setTimeout(() => { sentQ.current = q; update({ q: q || undefined }); }, 250);
    return () => clearTimeout(t);
  }, [text, update]);

  // ---- the rows ----
  const all = useMemo(() => machines ?? [], [machines]);
  const counts = useMemo(() => countByState(all), [all]);
  const options = useMemo(() => tableFilterOptions(all), [all]);
  const runningModels = useMemo(() => {
    if (!models) return () => null;
    const counts = modelCountsByMachine(models);
    return (id: string) => counts(id).running;
  }, [models]);
  const rows = useMemo(() => sortAndFilterMachines(all, query, { runningModels }), [all, query, runningModels]);
  const history = useMemo(() => cpuHistory(historyRows ?? [], all), [historyRows, all]);
  const filtered = hasTableFilters(query);

  const clearFilters = () => { setText(''); setQuery({ sort: query.sort, dir: query.dir }); };

  const blockMachine = async (m: MachineStatus) => {
    try {
      const res = await fetch(`/api/machines/${encodeURIComponent(m.id)}/block`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'manual block from machines page' }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        toast.success(`Blocked ${m.name}. Re-registration will be rejected.`);
        void refresh();
      } else {
        toast.error(data.error || 'Block failed');
      }
    } catch {
      toast.error('Block request failed');
    }
  };

  // A URL value with no machine behind it still shows in its dropdown, so the
  // control always says what the table is filtered by.
  const siteChoices = query.site && !options.sites.includes(query.site) ? [...options.sites, query.site] : options.sites;
  const backendChoices = query.backend && !options.backends.includes(query.backend) ? [...options.backends, query.backend] : options.backends;

  return (
    <MachinesShell>
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <div className="tab-group" role="group" aria-label="Filter by status">
          <StatusTab label="All" count={all.length} active={!query.status} onClick={() => update({ status: undefined })} />
          {FLEET_STATES.map(s => (
            <StatusTab key={s} label={FLEET_STATE_UI[s].label} count={counts[s]} state={s} active={query.status === s} onClick={() => update({ status: query.status === s ? undefined : s })} />
          ))}
        </div>

        <FilterSelect label="Site" allLabel="All sites" value={query.site ?? ''} choices={siteChoices} onChange={v => update({ site: v || undefined })} />
        <FilterSelect label="Backend" allLabel="All backends" value={query.backend ?? ''} choices={backendChoices} onChange={v => update({ backend: v || undefined })} />

        <div className="relative">
          <label htmlFor="machines-search" className="sr-only">Search machines by name or site</label>
          <input
            id="machines-search"
            type="search"
            value={text}
            onChange={e => setText(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { sentQ.current = text.trim(); update({ q: text.trim() || undefined }); } }}
            placeholder="Search name or site"
            autoComplete="off"
            spellCheck={false}
            className="w-56 bg-card border border-border rounded-btn px-3 py-1.5 text-xs text-ink placeholder:text-ink-hint focus:outline-none focus:border-focus transition-colors"
          />
        </div>

        <div className="ml-auto flex items-center gap-3 text-[11px] text-ink-label">
          <span role="status" className="font-mono tabular-nums">
            {loading ? '' : filtered ? `${rows.length} of ${all.length} machines` : `${all.length} machine${all.length === 1 ? '' : 's'}`}
          </span>
          {filtered && (
            <button type="button" onClick={clearFilters} className="text-ink-hint hover:text-ink underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-ink rounded-sm">
              Clear filters
            </button>
          )}
        </div>
      </div>

      <MachineTable
        rows={rows}
        all={all}
        query={query}
        onSort={(key: SortKey) => update(toggleSort(query, key))}
        history={history}
        runningModels={runningModels}
        onBlock={blockMachine}
        loading={loading}
        empty={all.length === 0
          ? <EmptyNote title="No machines connected" detail="Install the agent on a machine and it appears here once it registers." />
          : <EmptyNote title={noMatchTitle(query)} detail="Nothing in the fleet matches these filters right now." action={<button type="button" onClick={clearFilters} className="fl-btn fl-btn-secondary">Clear filters</button>} />}
      />

      <p className="text-[10px] text-ink-hint mt-3">
        Block deletes the machine and adds it to a permanent denylist. Re-registration is rejected until you remove the block from <code className="inline-code">blocked_machines</code>.
      </p>
    </MachinesShell>
  );
}

function noMatchTitle(q: TableQuery): string {
  const parts: string[] = [];
  if (q.site) parts.push(`at site ${q.site}`);
  if (q.backend) parts.push(`running ${q.backend}`);
  if (q.q) parts.push(`matching "${q.q}"`);
  const what = q.status ? `${FLEET_STATE_UI[q.status as FleetState].label.toLowerCase()} machines` : 'machines';
  return `No ${what}${parts.length ? ` ${parts.join(', ')}` : ''}`;
}

function StatusTab({ label, count, active, state, onClick }: { label: string; count: number; active: boolean; state?: FleetState; onClick: () => void }) {
  // Lagging and down counts take their colour only when non-zero, as in the sidebar.
  const tone = state === 'down' && count > 0 ? 'text-status-err' : state === 'lagging' && count > 0 ? 'text-status-warn' : '';
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={clsx('tab inline-flex items-center gap-1.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-ink', active && 'tab-active')}
    >
      {label}
      <span className={clsx('font-mono tabular-nums', tone || (active ? 'text-ink-label' : 'text-ink-hint'))}>{count}</span>
    </button>
  );
}

function FilterSelect({ label, allLabel, value, choices, onChange }: { label: string; allLabel: string; value: string; choices: string[]; onChange: (v: string) => void }) {
  return (
    <label className="inline-flex items-center">
      <span className="sr-only">{label}</span>
      <select
        value={value}
        onChange={e => onChange(e.target.value)}
        className={clsx(
          'bg-card border border-border rounded-btn px-2 py-1.5 text-[11px] focus:outline-none focus:border-focus transition-colors',
          value ? 'text-ink font-medium' : 'text-ink-label',
        )}
      >
        <option value="">{allLabel}</option>
        {choices.map(c => <option key={c} value={c}>{c}</option>)}
      </select>
    </label>
  );
}

function EmptyNote({ title, detail, action }: { title: string; detail: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 text-center">
      <div className="text-body-sm font-medium text-ink">{title}</div>
      <div className="text-[11px] text-ink-hint">{detail}</div>
      {action && <div className="mt-1">{action}</div>}
    </div>
  );
}
