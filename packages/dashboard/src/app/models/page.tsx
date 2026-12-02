'use client';

import { usePolling, useUrlState } from '@/lib/hooks';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ModelWithMachine, MachineStatus, ModelInstanceRow } from '@fleetlight/shared';
import clsx from 'clsx';
import { useToast } from '@/components/Toast';
import { copyToClipboard } from '@/lib/copyToClipboard';
import { copyModelApi } from '@/lib/modelApi';
import { estimateFit, estimateDiskFit, findBestFitMachine, type FitVerdict } from '@/lib/machineFit';
import { compareMachines, sortMachines } from '@/lib/machineOrder';
import { endpointHost, endpointUrl } from '@/lib/endpointHost';
import { machineAddress } from '@/lib/machineAddress';
import { apiModelName, servedNames } from '@/lib/servedNames';
import CopyIcon from '@/components/CopyIcon';
import EmptyState from '@/components/EmptyState';

async function fetchModels(): Promise<ModelWithMachine[]> {
  const res = await fetch('/api/models');
  if (!res.ok) return [];
  return res.json();
}

async function fetchMachines(): Promise<MachineStatus[]> {
  const res = await fetch('/api/machines');
  if (!res.ok) return [];
  // By name, then id (lib/machineOrder.ts).
  return sortMachines(await res.json());
}

async function fetchInstances(): Promise<ModelInstanceRow[]> {
  const res = await fetch('/api/instances');
  if (!res.ok) return [];
  return res.json();
}

type Bucket = 'serving' | 'available' | 'other';

// Available = the backend already knows it (it loads on request), OR the agent
// found the weights on disk with a path: a GGUF file or a safetensors folder
// (an MLX conversion or fine-tune someone deliberately placed on the host).
// HF *cache* entries stay in 'other' on purpose: on a busy host that cache is
// 40+ repos, most of them not LLMs (diffusers, SAM, detectors), and they'd
// bury the grid. ollama-cache without a running ollama daemon stays in 'other'.
function classify(m: ModelWithMachine): Bucket {
  if (m.status === 'running') return 'serving';
  if (m.status === 'available') return 'available';
  if ((m.source === 'gguf' || m.source === 'huggingface') && !!m.path) return 'available';
  return 'other';
}

// Collapse identical catalog entries that several machines all report (the
// same `llama3.1:8b` pulled on every Mac) into one card carrying the machine
// list. Only 'available' backend-catalog models collapse — disk finds have
// per-host paths and stay one card per host.
function collapseDuplicates(models: ModelWithMachine[]): { model: ModelWithMachine; machines: string[] }[] {
  const out: { model: ModelWithMachine; machines: string[] }[] = [];
  const byKey = new Map<string, { model: ModelWithMachine; machines: string[] }>();
  for (const m of models) {
    if (m.status !== 'available') { out.push({ model: m, machines: [m.machineName] }); continue; }
    const key = `${(m.displayName || m.name).toLowerCase()}|${m.backendType}|${m.quantization ?? ''}|${m.size ?? ''}`;
    const hit = byKey.get(key);
    if (hit) { if (!hit.machines.includes(m.machineName)) hit.machines.push(m.machineName); continue; }
    const entry = { model: m, machines: [m.machineName] };
    byKey.set(key, entry);
    out.push(entry);
  }
  return out;
}

export default function ModelsPage() {
  const { data: models, loading } = usePolling(fetchModels, 10000);
  const { data: machines } = usePolling(fetchMachines, 10000);
  // Endpoints poll faster than the model list — a started/stopped server should show
  // up within one tick. The list lifts to the page level so the header count and the
  // EndpointsByMachine table share the same dataset (no double-fetch).
  const { data: instances } = usePolling(fetchInstances, 5000);
  const [search, setSearch] = useState('');
  const [view, setView] = useUrlState<'lifecycle' | 'list'>('view', 'lifecycle');
  const [groupRaw, setGroupRaw] = useUrlState<'0' | '1'>('group', '0');
  const groupByMachine = groupRaw === '1';
  const setGroupByMachine = (v: boolean) => setGroupRaw(v ? '1' : '0');
  // Toolbar filters — URL-backed so a filtered view survives refresh/sharing.
  const [backendFilter, setBackendFilter] = useUrlState<string>('backend', '');
  const [sortBy, setSortBy] = useUrlState<'name' | 'size' | 'seen'>('sort', 'name');
  const [fitsRaw, setFitsRaw] = useUrlState<'0' | '1'>('fits', '0');
  const fitsOnly = fitsRaw === '1';

  const allModels = models || [];
  const q = search.toLowerCase();
  const onlineForFit = (machines ?? []).filter(m => m.status === 'online');
  // backendType, not backend: the /api/models response derives backendType
  // (via the backends-table join, 'disk' fallback) and doesn't carry the raw
  // per-model backend field.
  const backendsPresent = useMemo(
    () => [...new Set(allModels.map(m => m.backendType ?? 'disk'))].sort(),
    [allModels]);
  const filtered = useMemo(() => {
    let out = allModels;
    if (q) {
      out = out.filter(m =>
        m.name.toLowerCase().includes(q) ||
        m.displayName?.toLowerCase().includes(q) ||
        m.machineName.toLowerCase().includes(q));
    }
    if (backendFilter) out = out.filter(m => (m.backendType ?? 'disk') === backendFilter);
    if (fitsOnly) {
      // Keep running models (they demonstrably fit) plus anything whose size
      // estimate fits its home machine's current free RAM.
      out = out.filter(m => {
        if (m.status === 'running') return true;
        const home = onlineForFit.find(x => x.id === m.machineId);
        return home ? estimateFit(m.fileSizeBytes, home) === 'fits' : false;
      });
    }
    const bySeen = (m: ModelWithMachine) => m.lastSeen ? new Date(m.lastSeen).getTime() : 0;
    const byName = (m: ModelWithMachine) => (m.displayName || m.name).toLowerCase();
    return [...out].sort((a, b) =>
      sortBy === 'size' ? (b.fileSizeBytes ?? -1) - (a.fileSizeBytes ?? -1)
      : sortBy === 'seen' ? bySeen(b) - bySeen(a)
      : byName(a) < byName(b) ? -1 : byName(a) > byName(b) ? 1 : 0);
  }, [allModels, q, backendFilter, fitsOnly, sortBy, onlineForFit]);

  const buckets = useMemo(() => {
    const out: Record<Bucket, ModelWithMachine[]> = { serving: [], available: [], other: [] };
    for (const m of filtered) out[classify(m)].push(m);
    return out;
  }, [filtered]);
  // Embedding models get their own section: they're a different API surface
  // and mixing them into the chat-model grid just adds cards to scan past.
  const availableChat = useMemo(() => buckets.available.filter(m => !m.embedding), [buckets]);
  const availableEmbed = useMemo(() => buckets.available.filter(m => !!m.embedding), [buckets]);

  // "/" focuses search from anywhere on the page — "is X up?" is the question
  // this page exists to answer, so the search box is the primary control.
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      e.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Endpoint count = one per (machine, port). This is what the user wants to see —
  // servers launched by hand in screen/tmux all count individually now, even when
  // they share the same model name on different ports.
  const totalEndpoints = (instances ?? []).length;
  const visionCount = allModels.filter(m => m.type === 'vision').length;
  const onlineMachines = (machines ?? []).filter(m => m.status === 'online');
  const machinesWithMetrics = onlineMachines.filter(m => !!m.latestMetrics);

  return (
    <div className="max-w-[1400px]">
      {/* Header — sticky so search/tabs/group toggle stay reachable on long lists.
       * `-mx` + `px` cancels and re-applies the .fl-main padding so the sticky
       * surface extends edge-to-edge of the scroll container and doesn't reveal
       * scrolled content peeking through the side gutters. */}
      <div className="sticky top-0 z-20 -mx-[var(--fl-page-pad-x)] px-[var(--fl-page-pad-x)] pt-1 pb-3 mb-3 bg-page border-b border-border-light animate-fade-in">
        <div className="flex items-end justify-between mb-3">
          <div>
            <h1 className="font-display text-2xl font-bold tracking-tight">AI Models</h1>
            <p className="text-ink-label text-sm mt-1">
              <span className="metric-value text-ink">{totalEndpoints}</span> endpoint{totalEndpoints === 1 ? '' : 's'} across{' '}
              <span className="metric-value text-status-info">{machines?.length ?? 0}</span> machines
              {visionCount > 0 && <> · <span className="metric-value text-[#7c3aed]">{visionCount}</span> vision-capable</>}
            </p>
          </div>
          <div className="tab-group">
            <button onClick={() => setView('lifecycle')} className={clsx('tab', view === 'lifecycle' && 'tab-active')}>
              Lifecycle
            </button>
            <button onClick={() => setView('list')} className={clsx('tab', view === 'list' && 'tab-active')}>
              List
            </button>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <div className="relative flex-1">
            <input
              ref={searchRef}
              type="text"
              autoFocus
              placeholder="Find a model — name, machine, port or backend…"
              value={search}
              onChange={e => setSearch(e.target.value)}
              className="w-full bg-card border border-border rounded-btn pl-3 pr-16 py-2.5 text-[15px] text-ink placeholder:text-ink-hint focus:outline-none focus:border-focus focus:shadow-[0_0_0_3px_rgba(59,130,246,0.15)] transition-all"
            />
            <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[10px] font-mono text-ink-hint pointer-events-none select-none">
              {search ? `${(instances ?? []).filter(i => i.modelNames.some(n => n.toLowerCase().includes(q)) || i.machineName.toLowerCase().includes(q) || String(i.port).includes(q)).length} serving` : 'press /'}
            </span>
          </div>
          {view === 'lifecycle' && (
            <label className="flex items-center gap-1.5 text-[11px] text-ink-label cursor-pointer select-none whitespace-nowrap">
              <input
                type="checkbox"
                checked={groupByMachine}
                onChange={e => setGroupByMachine(e.target.checked)}
                className="accent-status-info"
              />
              Group by machine
            </label>
          )}
        </div>
        {/* Filter row: backend chips + sort + fits-only. Chips only render when
         * there's something to distinguish (≥2 backends present). */}
        <div className="flex items-center gap-2 mt-2 flex-wrap">
          {backendsPresent.length > 1 && (
            <div className="flex items-center gap-1.5 flex-wrap">
              {backendsPresent.map(b => (
                <button
                  key={b}
                  onClick={() => setBackendFilter(backendFilter === b ? '' : b)}
                  className={clsx('fl-chip', backendFilter === b && 'fl-chip-active')}
                >
                  {b}
                </button>
              ))}
            </div>
          )}
          <div className="ml-auto flex items-center gap-3">
            <label className="flex items-center gap-1.5 text-[11px] text-ink-label cursor-pointer select-none whitespace-nowrap"
              title="Hide models whose size estimate exceeds their machine's current free RAM">
              <input
                type="checkbox"
                checked={fitsOnly}
                onChange={e => setFitsRaw(e.target.checked ? '1' : '0')}
                className="accent-status-info"
              />
              Fits in free RAM
            </label>
            <select
              value={sortBy}
              onChange={e => setSortBy(e.target.value as 'name' | 'size' | 'seen')}
              className="bg-card border border-border rounded-btn px-2 py-1 text-[11px] text-ink-label focus:outline-none"
              title="Sort order within each section"
            >
              <option value="name">Sort: name</option>
              <option value="size">Sort: size</option>
              <option value="seen">Sort: last seen</option>
            </select>
          </div>
        </div>
      </div>

      {/* Per-machine memory / GPU strip — quick read on whether there's headroom to launch another model. */}
      {machinesWithMetrics.length > 0 && (
        <div className="grid gap-2 mb-5 grid-cols-1 md:grid-cols-2 lg:grid-cols-3">
          {machinesWithMetrics.map(m => (
            <MachineResourceCard key={m.id} machine={m} />
          ))}
        </div>
      )}

      {loading ? (
        <div className="grid grid-cols-3 gap-4">
          {[1, 2, 3].map(i => <div key={i} className="skeleton h-48" />)}
        </div>
      ) : view === 'lifecycle' ? (
        <div className="space-y-6">
          <EndpointsByMachine
            instances={instances ?? []}
            machines={onlineMachines}
            search={q}
          />

          <BucketSection
            title="Available"
            hint="known to a running backend, or on disk"
            accent="info"
            models={availableChat}
            groupByMachine={groupByMachine}
            collapseDuplicates={!groupByMachine}
            renderCard={(m, machines) => (
              m.status === 'available'
                ? <ModelCard key={cardKey(m)} model={m} machines={machines} />
                : <DiscoveredModelCard key={cardKey(m)} model={m} allMachines={onlineMachines} />
            )}
            emptyText="No models available."
            emptyHint="Models a running backend knows, plus GGUF files and safetensors folders in the scanned model dirs, appear here."
            emptyHref="/docs"
            emptyActionLabel="How model discovery works"
          />

          {availableEmbed.length > 0 && (
            <BucketSection
              title="Embeddings"
              hint="serve /v1/embeddings, not chat"
              accent="info"
              models={availableEmbed}
              groupByMachine={groupByMachine}
              collapseDuplicates={!groupByMachine}
              renderCard={(m, machines) => (
                m.status === 'available'
                  ? <ModelCard key={cardKey(m)} model={m} machines={machines} />
                  : <DiscoveredModelCard key={cardKey(m)} model={m} allMachines={onlineMachines} />
              )}
              emptyText="No embedding models."
              collapsible
            />
          )}

          <BucketSection
            title="Cached & Other"
            hint="cache entries: the Hugging Face hub cache, or ollama models with no ollama daemon running"
            accent="muted"
            models={buckets.other}
            groupByMachine={groupByMachine}
            renderCard={(m) => <DiscoveredModelCard key={cardKey(m)} model={m} allMachines={onlineMachines} />}
            emptyText="No additional cached models."
            emptyHint="Hugging Face and ollama cache entries show up here."
            collapsible
            defaultCollapsed={!q}
          />
        </div>
      ) : (
        /* ============ LIST VIEW ============ */
        <div className="fl-card p-0 overflow-hidden animate-slide-up">
          <table className="w-full text-[13px]">
            <thead>
              <tr className="border-b border-border">
                <th className="px-5 py-3 text-left fl-label">State</th>
                <th className="px-3 py-3 text-left fl-label">Model</th>
                <th className="px-3 py-3 text-left fl-label">Type</th>
                <th className="px-3 py-3 text-left fl-label">Machine</th>
                <th className="px-3 py-3 text-left fl-label">Backend</th>
                <th className="px-3 py-3 text-left fl-label">Size</th>
                <th className="px-3 py-3 text-left fl-label">Quant</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 ? (
                <tr><td colSpan={7} className="px-5 py-10 text-center text-ink-hint">No models found</td></tr>
              ) : (
                [...filtered]
                  .sort((a, b) => bucketOrder(classify(a)) - bucketOrder(classify(b)))
                  .map((model) => {
                    const bucket = classify(model);
                    return (
                    <tr key={cardKey(model)} className="group table-row border-b border-border/20">
                      <td className="px-5 py-2.5">
                        <BucketDot bucket={bucket} />
                      </td>
                      <td className="px-3 py-2.5 font-mono font-medium text-xs">
                        {/* The label can differ from the id a client passes
                            (Meta-Llama-3.1-8B-Instruct-4bit vs mlx-community/…), hence the copy. */}
                        <div className="flex items-center gap-1">
                          <span>{model.displayName || model.name}</span>
                          {bucket === 'serving' && <CopyNameButton name={apiModelName(model.name)} />}
                        </div>
                      </td>
                      <td className="px-3 py-2.5">
                        <TypeBadge type={model.type} embedding={model.embedding} />
                      </td>
                      <td className="px-3 py-2.5 text-ink-label text-xs">{model.machineName}</td>
                      <td className="px-3 py-2.5 text-ink-hint text-xs font-mono">{model.backendType}</td>
                      <td className="px-3 py-2.5 text-ink-hint text-xs">{model.size || '—'}</td>
                      <td className="px-3 py-2.5 text-ink-hint text-xs font-mono">{model.quantization || '—'}</td>
                    </tr>
                    );
                  })
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function cardKey(m: ModelWithMachine) {
  return `${m.machineId}-${m.name}-${m.path ?? ''}`;
}
function bucketOrder(b: Bucket) {
  return b === 'serving' ? 0 : b === 'available' ? 1 : 2;
}

/* ============ BUCKET SECTION ============ */

interface BucketSectionProps {
  title: string;
  hint?: string;
  accent: 'ok' | 'info' | 'muted';
  models: ModelWithMachine[];
  groupByMachine: boolean;
  // When set, identical backend-catalog entries across machines render as one
  // card; renderCard receives the machine names the card stands for.
  collapseDuplicates?: boolean;
  renderCard: (m: ModelWithMachine, machines?: string[]) => React.ReactNode;
  emptyText: string;
  emptyHint?: string;
  emptyHref?: string;
  emptyActionLabel?: string;
  collapsible?: boolean;
  defaultCollapsed?: boolean;
  children?: React.ReactNode;
}

function BucketSection({
  title, hint, accent, models, groupByMachine, collapseDuplicates: collapse, renderCard, emptyText, emptyHint, emptyHref, emptyActionLabel, collapsible, defaultCollapsed, children,
}: BucketSectionProps) {
  const [open, setOpen] = useState(collapsible ? !defaultCollapsed : true);
  // A section that starts collapsed pops open when the caller flips
  // defaultCollapsed off — e.g. a search query that may match hidden items.
  useEffect(() => {
    if (collapsible && !defaultCollapsed) setOpen(true);
  }, [collapsible, defaultCollapsed]);
  const ledClass = accent === 'ok' ? 'led-ok' : accent === 'info' ? 'led-info' : 'led-off';
  const countClass = accent === 'ok' ? 'text-status-ok' : accent === 'info' ? 'text-status-info' : 'text-ink-hint';

  const items = useMemo(
    () => collapse ? collapseDuplicates(models) : models.map(m => ({ model: m, machines: [m.machineName] })),
    [models, collapse],
  );

  const grouped = useMemo(() => {
    if (!groupByMachine) return null;
    const map = new Map<string, { name: string; ip: string; models: ModelWithMachine[] }>();
    for (const m of models) {
      if (!map.has(m.machineId)) map.set(m.machineId, { name: m.machineName, ip: m.machineIp, models: [] });
      map.get(m.machineId)!.models.push(m);
    }
    // The fleet-wide machine order (lib/machineOrder.ts), not first-model order.
    return sortMachines(Array.from(map.entries()).map(([id, v]) => ({ id, ...v })));
  }, [models, groupByMachine]);

  return (
    <section className="animate-slide-up">
      <button
        type="button"
        onClick={() => collapsible && setOpen(o => !o)}
        className={clsx(
          'flex items-baseline gap-3 w-full text-left mb-2',
          collapsible ? 'cursor-pointer hover:opacity-80' : 'cursor-default',
        )}
      >
        <span className={clsx('led', ledClass)} style={{ width: 8, height: 8, transform: 'translateY(-2px)' }} />
        <span className="text-section-title text-ink">{title}</span>
        <span className={clsx(
          'text-[11px] font-mono px-1.5 py-0.5 rounded bg-card-alt border border-border/50',
          countClass,
        )} title={items.length !== models.length ? `${models.length} entries across machines, ${items.length} distinct` : undefined}>
          {items.length}
        </span>
        {hint ? (
          <span className="text-[11px] text-ink-hint font-normal flex-1 truncate">{hint}</span>
        ) : <span className="flex-1" />}
        {collapsible && (
          <span className="text-[11px] text-ink-hint font-mono">{open ? '▾' : '▸'}</span>
        )}
      </button>
      <div className="border-t border-border-light mb-3" />

      {open && (
        models.length === 0 ? (
          <EmptyState compact title={emptyText} hint={emptyHint} actionHref={emptyHref} actionLabel={emptyActionLabel} />
        ) : grouped ? (
          <div className="space-y-4">
            {grouped.map(g => (
              <div key={g.id}>
                <div className="flex items-center gap-2 mb-2 text-[11px]">
                  <span className="font-semibold text-ink">{g.name}</span>
                  <span className="font-mono text-ink-hint">{g.ip}</span>
                  <span className="font-mono text-ink-hint">· {g.models.length}</span>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
                  {g.models.map(m => renderCard(m))}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
            {items.map(it => renderCard(it.model, it.machines))}
          </div>
        )
      )}

      {open && children}
    </section>
  );
}

/* ============ MODEL CARD ============ */

// A backend-catalog entry (status 'available') in Available / Embeddings.
// Running models are rows of the Serving now table, not cards.
function ModelCard({ model, machines }: { model: ModelWithMachine; machines?: string[] }) {
  // Collapsed duplicate: the same catalog entry on several machines.
  const machineNames = machines && machines.length > 1 ? machines : [model.machineName];
  return (
    <div className="fl-card transition-all relative">
      <div className="flex items-center justify-between mb-2 gap-2">
        <TypeBadge type={model.type} embedding={model.embedding} />
      </div>

      <div className="font-mono text-[13px] font-semibold text-ink leading-tight mb-2 truncate" title={model.name}>
        {model.displayName || model.name}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
        {machineNames.map(n => (
          <span key={n} className={clsx('font-mono', machineNames.length > 1 ? 'px-1.5 py-0.5 rounded bg-card-alt border border-border/50 text-ink-label' : 'text-ink-hint')}>
            {n}
          </span>
        ))}
        <span className="font-mono px-1.5 py-0.5 rounded bg-card-alt border border-border/50 text-ink-hint">
          {model.backendType}
        </span>
        {model.size && <span className="font-mono text-ink-hint">{model.size}</span>}
        {model.quantization && <span className="font-mono text-ink-hint">{model.quantization}</span>}
      </div>
    </div>
  );
}

// A model the agent found on disk (or in a cache). Read-only: the card shows
// where it lives and whether it would fit, not how to start it.
function DiscoveredModelCard({ model, allMachines = [] }: {
  model: ModelWithMachine;
  allMachines?: MachineStatus[];
}) {
  // Source label is shown only for non-GGUF disk finds — GGUF is implied.
  // 'LOCAL' = an HF-format (safetensors) folder outside the HF cache, e.g. an
  // MLX fine-tune dropped in $HOME.
  const sourceLabel: string | null =
    model.source === 'huggingface' ? (model.path ? 'LOCAL' : 'HF') :
    model.source === 'ollama-cache' ? 'OLLAMA' :
    null;

  const displayName = model.displayName || model.name;

  // Headroom check on THIS card's home machine, plus a best-fit hint that points
  // elsewhere if the model is too big for its home but fits comfortably on another.
  const homeMachine = allMachines.find(mm => mm.id === model.machineId);
  const homeFit: FitVerdict = homeMachine ? estimateFit(model.fileSizeBytes, homeMachine) : 'unknown';
  const diskFit: FitVerdict = homeMachine ? estimateDiskFit(model.fileSizeBytes, homeMachine) : 'unknown';
  const bestFit = (homeFit === 'no-fit' || homeFit === 'tight')
    ? findBestFitMachine(model.fileSizeBytes, allMachines.filter(mm => mm.id !== model.machineId))
    : null;

  return (
    <div className="fl-card group transition-all relative">
      <div className="flex items-center justify-between mb-2 gap-2">
        <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
          <TypeBadge type={model.type} embedding={model.embedding} />
          {sourceLabel && (
            <span className="text-[8px] px-1 py-0.5 rounded font-bold tracking-wider bg-card-alt text-ink-hint" title={model.path ?? undefined}>
              {sourceLabel}
            </span>
          )}
          {model.mmprojPath && (
            <span className="text-[8px] px-1 py-0.5 rounded font-bold tracking-wider bg-[#f3e8ff] text-[#7c3aed]" title="Has multimodal projector">
              MMPROJ
            </span>
          )}
        </div>
      </div>

      <div className="font-mono text-[13px] font-semibold text-ink leading-tight mb-2 truncate" title={model.path ?? displayName}>
        {displayName}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono text-ink-hint">
        <span>{model.machineName}</span>
        {model.quantization && (
          <span className="px-1.5 py-0.5 rounded bg-card-alt border border-border/50">{model.quantization}</span>
        )}
        {model.fileSizeBytes && <span>{formatFileSize(model.fileSizeBytes)}</span>}
        {homeFit === 'no-fit' && (
          <span
            className="px-1.5 py-0.5 rounded bg-status-err-bg text-status-err border border-status-err/30 font-semibold uppercase tracking-wider"
            title={`Estimated need ~${((model.fileSizeBytes! / (1024 ** 3)) * 1.3).toFixed(1)} GB · free on ${homeMachine?.name}: ~${((homeMachine!.latestMetrics!.ramTotalGb - homeMachine!.latestMetrics!.ramUsedGb) * 0.9).toFixed(1)} GB`}
          >
            won't fit
          </span>
        )}
        {homeFit === 'tight' && (
          <span
            className="px-1.5 py-0.5 rounded bg-status-warn-bg text-status-warn border border-status-warn/30 font-semibold uppercase tracking-wider"
            title="Within 20% of free RAM — expect swap or OOM under load"
          >
            tight
          </span>
        )}
        {bestFit && (
          <span
            className="px-1.5 py-0.5 rounded bg-status-info-bg text-status-info border border-status-info/30 font-semibold uppercase tracking-wider"
            title={`Better fit on ${bestFit.name} (more free RAM)`}
          >
            best on {bestFit.name}
          </span>
        )}
        {diskFit === 'no-fit' && (
          <span
            className="px-1.5 py-0.5 rounded bg-status-err-bg text-status-err border border-status-err/30 font-semibold uppercase tracking-wider"
            title={`Disk too full on ${homeMachine?.name} — ${((model.fileSizeBytes! / (1024 ** 3)).toFixed(1))} GB needed`}
          >
            disk full
          </span>
        )}
        {diskFit === 'tight' && (
          <span
            className="px-1.5 py-0.5 rounded bg-status-warn-bg text-status-warn border border-status-warn/30 font-semibold uppercase tracking-wider"
            title="Disk near full — fits but leaves little headroom for OS cache/swap"
          >
            disk tight
          </span>
        )}
      </div>
    </div>
  );
}

/* ============ ENDPOINTS BY MACHINE ============ */
// Port-first, per-machine grouped table reading from /api/instances. Each row is
// one running inference endpoint the agent detected.

const BACKEND_CHIP_CLASS: Record<ModelInstanceRow['backend'], string> = {
  ollama:          'bg-[#fef3c7] text-[#92400e] border-[#fcd34d]/60',
  vllm:            'bg-[#dbeafe] text-[#1e40af] border-[#93c5fd]/60',
  llamacpp:        'bg-[#dcfce7] text-[#166534] border-[#86efac]/60',
  lmstudio:        'bg-[#ede9fe] text-[#5b21b6] border-[#c4b5fd]/60',
  mlx:             'bg-[#fce7f3] text-[#9d174d] border-[#f9a8d4]/60',
  tgi:             'bg-[#fed7aa] text-[#9a3412] border-[#fdba74]/60',
  // llama-swap is conceptually a proxy/router — use a neutral slate so it visually
  // separates from the single-model backends it fronts.
  'llama-swap':    'bg-[#e2e8f0] text-[#334155] border-[#cbd5e1]/80',
  'openai-compat': 'bg-card-alt text-ink-label border-border/60',
};

function backendLabel(b: ModelInstanceRow['backend']): string {
  if (b === 'llamacpp') return 'llama.cpp';
  if (b === 'llama-swap') return 'llama-swap';
  if (b === 'openai-compat') return 'openai-compat';
  return b;
}

function formatUptime(startedAt: string | undefined): string | null {
  if (!startedAt) return null;
  const start = new Date(startedAt).getTime();
  if (!Number.isFinite(start)) return null;
  const elapsedSec = Math.max(0, Math.floor((Date.now() - start) / 1000));
  if (elapsedSec < 60) return `${elapsedSec}s`;
  const minutes = Math.floor(elapsedSec / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}

function formatMb(mb: number | undefined): string | null {
  if (mb === undefined || mb === null) return null;
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${mb} MB`;
}

type EndpointSort = 'model' | 'port' | 'gpu';

// Pull a human hint out of an external process's cmdline — the script or
// module that was run (model_server.py, mlx_vlm.server, vllm) — so an
// "openai-compat / External" row says *what* is serving, not just that
// something is. Returns null when the cmdline gives nothing better than the
// backend chip already does (llama-server, ollama serve…).
function scriptHint(cmdline: string | undefined, backend: ModelInstanceRow['backend']): string | null {
  if (!cmdline) return null;
  if (backend !== 'openai-compat' && backend !== 'mlx' && backend !== 'vllm' && backend !== 'tgi') return null;
  const mod = cmdline.match(/\s-m\s+([\w.]+)/);
  if (mod && !/^\S*\.(gguf|bin|safetensors)$/i.test(mod[1])) return mod[1];
  const script = cmdline.match(/(\S+\.(?:py|js|ts|sh))(?:\s|$)/);
  if (script) return script[1].split('/').pop() ?? null;
  return null;
}

interface EndpointsByMachineProps {
  instances: ModelInstanceRow[];
  machines: MachineStatus[];
  search: string;
}

function EndpointsByMachine({ instances, machines, search }: EndpointsByMachineProps) {
  // Sort persists via URL state so deep-links share the view. Default 'model':
  // one flat list across machines, alphabetical — "is invoice-extractor online?" is a
  // glance, not a scan of every host's port table. 'port' keeps the per-machine
  // blocks (stable identifier); 'gpu' surfaces the heaviest tenants first.
  const [sort, setSort] = useUrlState<EndpointSort>('endpointSort', 'model');
  const q = search.toLowerCase();
  const filtered = q
    ? instances.filter(i =>
        i.modelNames.some(n => n.toLowerCase().includes(q)) ||
        i.machineName.toLowerCase().includes(q) ||
        String(i.port).includes(q) ||
        i.backend.toLowerCase().includes(q))
    : instances;

  // Build the per-machine groups in machine-list order so layout is stable across
  // re-renders. Include online machines with zero endpoints — empty state per host
  // tells the user "we looked here too and found nothing."
  const groups = useMemo(() => {
    const byMachine = new Map<string, ModelInstanceRow[]>();
    for (const inst of filtered) {
      const list = byMachine.get(inst.machineId) ?? [];
      list.push(inst);
      byMachine.set(inst.machineId, list);
    }
    // Apply the chosen sort inside each machine group. We sort the inner lists
    // (not across machines) so the per-machine grouping is preserved.
    const compare = (a: ModelInstanceRow, b: ModelInstanceRow): number => {
      if (sort === 'gpu') {
        // GPU desc, then port asc as a stable tiebreaker. Endpoints with no
        // gpuMb (Apple Silicon, ollama on macOS) sort below those that have it.
        const ag = a.gpuMb ?? -1;
        const bg = b.gpuMb ?? -1;
        if (ag !== bg) return bg - ag;
      }
      return a.port - b.port;
    };
    const entries = machines
      .map(m => ({ machine: m, list: [...(byMachine.get(m.id) ?? [])].sort(compare) }))
      .sort((a, b) => {
        const aHas = a.list.length > 0 ? 0 : 1;
        const bHas = b.list.length > 0 ? 0 : 1;
        if (aHas !== bHas) return aHas - bHas;
        return compareMachines(a.machine, b.machine);
      });
    return entries;
  }, [filtered, machines, sort]);

  const totalGpuMb = filtered.reduce((acc, i) => acc + (i.gpuMb ?? 0), 0);

  // Flat, model-first ordering for the 'model' view: every endpoint on every
  // machine, alphabetical by primary model name, machine as a column.
  const byModel = useMemo(() => {
    const machineById = new Map(machines.map(m => [m.id, m]));
    return filtered
      .map(inst => ({ inst, machine: machineById.get(inst.machineId) }))
      .filter((x): x is { inst: ModelInstanceRow; machine: MachineStatus } => !!x.machine)
      .sort((a, b) => {
        const an = (a.inst.modelNames[0] ?? '').toLowerCase();
        const bn = (b.inst.modelNames[0] ?? '').toLowerCase();
        return an < bn ? -1 : an > bn ? 1 : compareMachines(a.machine, b.machine) || a.inst.port - b.inst.port;
      });
  }, [filtered, machines]);
  const anyGpu = filtered.some(i => i.gpuMb !== undefined && i.gpuMb !== null);

  return (
    <section className="animate-slide-up">
      <div className="flex items-baseline gap-3 w-full text-left mb-2">
        <span className="led led-ok" style={{ width: 8, height: 8, transform: 'translateY(-2px)' }} />
        <span className="text-section-title text-ink">Serving now</span>
        <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-card-alt border border-border/50 text-status-ok">
          {filtered.length}
        </span>
        {totalGpuMb > 0 && (
          <span className="text-[11px] text-ink-hint font-normal">
            · {(totalGpuMb / 1024).toFixed(1)} GB GPU in use
          </span>
        )}
        <span className="flex-1" />
        <div className="tab-group" role="tablist" aria-label="Endpoint sort order">
          <button
            type="button"
            onClick={() => setSort('model')}
            className={clsx('tab', sort === 'model' && 'tab-active')}
            title="One flat list across all machines, alphabetical by model name"
          >
            by model
          </button>
          <button
            type="button"
            onClick={() => setSort('port')}
            className={clsx('tab', sort === 'port' && 'tab-active')}
            title="Group by machine, sorted by port (ascending)"
          >
            by port
          </button>
          <button
            type="button"
            onClick={() => setSort('gpu')}
            className={clsx('tab', sort === 'gpu' && 'tab-active')}
            title="Sort each machine's endpoints by GPU memory used (descending) — heaviest tenants first"
          >
            by GPU
          </button>
        </div>
      </div>
      <div className="border-t border-border-light mb-3" />

      {groups.length === 0 ? (
        <div className="text-ink-hint text-sm border-l border-border/30 pl-4 py-2 italic">
          <EmptyState compact title="No online machines" hint="Serving endpoints appear when at least one agent is pushing. Check the Machines page if the fleet should be up." actionHref="/machines" actionLabel="Machines" />
        </div>
      ) : sort === 'model' ? (
        // !p-0, not p-0: .fl-card's padding beats plain utilities (it is unlayered CSS),
        // and the table needs the card's full width.
        <div className="fl-card !p-0 overflow-hidden">
          {byModel.length === 0 ? (
            <div className="text-ink-hint text-sm px-4 py-3 italic">
              {q ? `No running endpoint matches "${search}". Check Available below — it may be on disk but not started.` : 'No endpoints detected on any online machine.'}
            </div>
          ) : (
            // Ten columns don't fit a narrow window: the table scrolls inside
            // the card (not the page), so Actions stays reachable.
            <div className="overflow-x-auto">
              <table className="w-full text-[12px]">
                <thead>
                  <tr className="border-b border-border-light">
                    <th className="px-3 py-2 text-left fl-label w-8"></th>
                    <th className="px-2 py-2 text-left fl-label">Model ↑</th>
                    <th className="px-2 py-2 text-left fl-label">Machine</th>
                    <th className="px-2 py-2 text-left fl-label">Port</th>
                    <th className="px-2 py-2 text-left fl-label">Backend</th>
                    <th className="px-2 py-2 text-left fl-label">Ctx</th>
                    <th className="px-2 py-2 text-left fl-label">{anyGpu ? 'GPU · RAM' : 'RAM'}</th>
                    <th className="px-2 py-2 text-left fl-label">Uptime</th>
                    <th className="px-2 py-2 text-left fl-label">Source</th>
                    <th className="px-3 py-2 text-right fl-label">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {byModel.map(({ inst, machine }) => (
                    <EndpointRow key={`${inst.machineId}:${inst.port}`} machine={machine} instance={inst} showMachine showGpu={anyGpu} />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {groups.map(g => (
            <MachineEndpointsBlock key={g.machine.id} machine={g.machine} instances={g.list} sort={sort} />
          ))}
        </div>
      )}
    </section>
  );
}

function MachineEndpointsBlock({ machine, instances, sort }: { machine: MachineStatus; instances: ModelInstanceRow[]; sort: EndpointSort }) {
  const gpuTotal = instances.reduce((acc, i) => acc + (i.gpuMb ?? 0), 0);
  // The addresses sit on the header row so operators can copy the right one
  // without bouncing to /machines: the agent IP and the VPN one; loopback is
  // dropped (lib/machineAddress.ts). The first instance's machineVpnIp is
  // joined from the machines table — the same across one machine's instances.
  const { address, kind, vpnIp, note } = machineAddress({
    ip: machine.ip,
    vpnIp: instances[0]?.machineVpnIp ?? machine.vpnIp,
    lanIp: machine.lanIp,
  });
  // Apple Silicon and other unified-memory hosts have no per-process GPU
  // figure — a column of dashes reads as "broken", so the header says RAM.
  const showGpu = instances.some(i => i.gpuMb !== undefined && i.gpuMb !== null);
  return (
    <div className="fl-card !p-0 overflow-hidden">
      <div className="flex items-center gap-2 px-4 py-2 border-b border-border-light bg-card-alt">
        <span className="font-semibold text-ink text-[13px]">{machine.name}</span>
        {address ? (
          <CopyValueButton
            value={address}
            what={kind === 'vpn' ? 'VPN address' : 'address'}
            title={kind === 'vpn' ? 'VPN address — use this from outside the LAN. Click to copy' : 'LAN address. Click to copy'}
            className={clsx('font-mono text-[11px] tabular-nums', kind === 'ip' ? 'text-ink-hint' : 'text-status-info')}
          >
            {kind === 'vpn' ? `vpn · ${address}` : address}
          </CopyValueButton>
        ) : (
          <span className="text-[11px] text-ink-hint">{note}</span>
        )}
        {vpnIp && (
          <CopyValueButton
            value={vpnIp}
            what="VPN address"
            title="VPN address — use this from outside the LAN. Click to copy"
            className="font-mono text-[11px] tabular-nums text-status-info"
          >
            vpn · {vpnIp}
          </CopyValueButton>
        )}
        <span className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-card border border-border/50 text-ink-label">
          {instances.length} endpoint{instances.length === 1 ? '' : 's'}
        </span>
        {gpuTotal > 0 && (
          <span className="font-mono text-[11px] text-ink-hint">· {(gpuTotal / 1024).toFixed(1)} GB GPU</span>
        )}
      </div>
      {instances.length === 0 ? (
        <div className="text-ink-hint text-sm px-4 py-3 italic">
          No endpoints detected. The agent looks for vllm, llama-server, ollama, mlx_lm.server, and dockerized variants every 5s.
        </div>
      ) : (
        // Scrolls inside the card on a narrow window; the header row stays put.
        <div className="overflow-x-auto">
          <table className="w-full text-[12px]">
            <thead>
              <tr className="border-b border-border-light">
                <th className="px-3 py-2 text-left fl-label w-8"></th>
                <th className="px-2 py-2 text-left fl-label">
                  Port {sort === 'port' && <span className="text-ink-hint">↑</span>}
                </th>
                <th className="px-2 py-2 text-left fl-label">Backend</th>
                <th className="px-2 py-2 text-left fl-label">Model(s)</th>
                <th className="px-2 py-2 text-left fl-label">Ctx</th>
                <th className="px-2 py-2 text-left fl-label">
                  {showGpu ? 'GPU · RAM' : 'RAM'} {sort === 'gpu' && <span className="text-ink-hint">↓</span>}
                </th>
                <th className="px-2 py-2 text-left fl-label">Uptime</th>
                <th className="px-2 py-2 text-left fl-label">Source</th>
                <th className="px-3 py-2 text-right fl-label">Actions</th>
              </tr>
            </thead>
            <tbody>
              {instances.map(inst => (
                <EndpointRow key={`${inst.machineId}:${inst.port}`} machine={machine} instance={inst} showGpu={showGpu} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function EndpointRow({ machine, instance, showMachine = false, showGpu = true }: {
  machine: MachineStatus;
  instance: ModelInstanceRow;
  // Flat (by-model) view: machine becomes a column since rows aren't grouped.
  showMachine?: boolean;
  // Whether this table has a GPU figure at all (false on unified-memory hosts).
  showGpu?: boolean;
}) {
  const toast = useToast();

  // The endpoint may expose multiple callable names — typically a base model
  // plus one or more LoRA adapters (vllm with --lora-modules), or an ollama
  // daemon's full tag catalog. For backends where the extras are *structurally*
  // related to the primary (vllm LoRA), we surface them so adapters are
  // discoverable. For ollama the "extras" are just the daemon's `ollama list`
  // catalog — already visible in the List tab and /v1/models — so suppressing
  // them keeps the lifecycle view focused on "what's serving" rather than
  // "what's cached on disk."
  // lib/servedNames.ts: the primary + extra names, spelled as a client passes
  // them (what each name's copy button copies).
  const primaryModel = instance.modelNames[0] ?? '(unknown)';
  const { primary: primaryName, extras: extraNames } = servedNames(instance);
  const loadedHint =
    instance.backend === 'ollama' && instance.loadedModelNames && instance.loadedModelNames.length > 0
      ? `loaded: ${instance.loadedModelNames.join(', ')}`
      : null;

  const uptime = formatUptime(instance.startedAt);
  const gpu = formatMb(instance.gpuMb);
  const ram = formatMb(instance.ramMb);

  // The host clients dial (lib/endpointHost.ts): the VPN address — copy-paste
  // from any VPN-attached machine works whatever LAN the operator is on —
  // else the LAN IP. Copy curl and the port's Copy endpoint both use it.
  const host = endpointHost({ vpnIp: instance.machineVpnIp, ip: machine.ip });
  const endpoint = endpointUrl(host, instance.port);
  const curl = buildCurl({
    host,
    port: instance.port,
    modelName: apiModelName(primaryModel),
    backendType: instance.backend,
  });

  // cmdline tooltip wins over `pid X` text — surfaces *how* an external process
  // was launched so users don't need to ssh in to read the screen session.
  const tooltipText = instance.cmdline ?? (instance.pid ? `pid ${instance.pid}` : '');
  const hint = scriptHint(instance.cmdline, instance.backend);

  const modelCell = (
        <td className="px-2 py-2 align-middle">
          <div className="flex flex-col gap-0.5 min-w-0" title={tooltipText}>
            <div className="flex items-center gap-1 min-w-0">
              <button
                type="button"
                onClick={() => copyModelApi(primaryModel, toast)}
                className="font-mono text-[12px] text-ink truncate hover:underline text-left"
                style={{ maxWidth: 360 }}
                title={`Copy API base URL + model id for ${primaryModel}`}
              >
                {primaryModel}
              </button>
              {primaryName && <CopyNameButton name={primaryName} />}
            </div>
            {/* Sibling names served by the same endpoint. For vllm these are
                LoRA adapters loaded via --lora-modules and the base/adapter
                relationship is meaningful, so we show every one with an
                "adapter" badge. For ollama the daemon advertises every model
                in `ollama list` and only one loads at a time, so the badge
                would be misleading — just show them indented. Either way,
                each name is independently callable through the gateway. */}
            {extraNames.map(name => {
              const isLora = instance.backend === 'vllm';
              return (
                <div key={name} className="flex items-center gap-1.5 pl-3 -mt-0.5">
                  <span className="text-ink-hint text-[10px]">↳</span>
                  {isLora && (
                    <span
                      className="text-[9px] px-1 py-0.5 rounded bg-card-alt border border-border/40 text-ink-hint font-mono uppercase tracking-wide"
                      title="LoRA adapter loaded on this endpoint"
                    >
                      lora
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => copyModelApi(name, toast)}
                    className="font-mono text-[11px] text-ink-label truncate hover:underline text-left"
                    style={{ maxWidth: 320 }}
                    title={`Copy API base URL + model id for ${name}`}
                  >
                    {name}
                  </button>
                  <CopyNameButton name={name} />
                </div>
              );
            })}
            <div className="flex items-center gap-1.5 flex-wrap">
              {loadedHint && (
                <span className="text-[10px] text-status-ok font-mono truncate" style={{ maxWidth: 240 }} title={loadedHint}>
                  {loadedHint}
                </span>
              )}
              {hint && (
                <span className="text-[10px] text-ink-label font-mono truncate" style={{ maxWidth: 200 }} title={instance.cmdline}>
                  {hint}
                </span>
              )}
              {instance.pid !== undefined && (
                <span className="text-[10px] text-ink-hint font-mono">pid {instance.pid}</span>
              )}
            </div>
          </div>
        </td>
  );

  return (
    <>
      <tr className="group border-b border-border/20 hover:bg-card-alt/40">
        <td className="px-3 py-2 align-middle">
          <span className="led led-ok" title="Endpoint responded to last fingerprint probe" />
        </td>
        {showMachine ? (
          <>
            {modelCell}
            {/* Name only, and free to wrap (rows are two lines anyway): the
                Actions column needs the room, and the port next door copies
                host:port. */}
            <td className="px-2 py-2 align-middle">
              <span className="text-[12px] font-semibold text-ink" title={`Endpoint ${endpoint}.`}>
                {machine.name}
              </span>
            </td>
            <td className="px-2 py-2 align-middle">
              <CopyValueButton value={endpoint} what="endpoint" title={`Copy endpoint ${endpoint}.`} className="font-mono text-[13px] font-semibold text-ink">
                {instance.port}
              </CopyValueButton>
            </td>
            <td className="px-2 py-2 align-middle">
              <span className={clsx('font-mono text-[10px] px-1.5 py-0.5 rounded border', BACKEND_CHIP_CLASS[instance.backend])}>
                {backendLabel(instance.backend)}
              </span>
            </td>
          </>
        ) : (
          <>
            <td className="px-2 py-2 align-middle">
              <CopyValueButton value={endpoint} what="endpoint" title={`Copy endpoint ${endpoint}.`} className="font-mono text-[13px] font-semibold text-ink">
                {instance.port}
              </CopyValueButton>
            </td>
            <td className="px-2 py-2 align-middle">
              <span className={clsx('font-mono text-[10px] px-1.5 py-0.5 rounded border', BACKEND_CHIP_CLASS[instance.backend])}>
                {backendLabel(instance.backend)}
              </span>
            </td>
            {modelCell}
          </>
        )}
        <td className="px-2 py-2 align-middle font-mono text-[11px] text-ink-hint">
          {instance.contextLength ? instance.contextLength.toLocaleString() : '—'}
        </td>
        <td className="px-2 py-2 align-middle font-mono text-[11px] text-ink-hint">
          {showGpu && (gpu ? <span className="text-ink">{gpu}</span> : '—')}
          {ram && <span className={showGpu ? 'ml-1' : ''}>{showGpu ? '· ' : ''}{ram}</span>}
          {!showGpu && !ram && '—'}
        </td>
        <td className="px-2 py-2 align-middle font-mono text-[11px] text-ink-hint">
          {uptime ?? '—'}
        </td>
        <td className="px-2 py-2 align-middle">
          <div className="flex items-center gap-1">
            <span
              className="text-[10px] px-1.5 py-0.5 rounded bg-card-alt border border-border/60 text-ink-label font-mono"
              title={`detected via ${instance.detectionMethod}`}
            >
              {instance.detectionMethod}
            </span>
            {instance.supervisor && instance.supervisor !== 'manual' && (
              <span
                className={clsx(
                  'text-[10px] px-1.5 py-0.5 rounded border font-mono',
                  instance.supervisor === 'screen' || instance.supervisor === 'tmux'
                    ? 'bg-status-warn-bg border-status-warn/40 text-status-warn'
                    : 'bg-card-alt border-border/60 text-ink-hint',
                )}
                title={SUPERVISOR_HINT[instance.supervisor] ?? instance.supervisor}
              >
                {instance.supervisor}
              </span>
            )}
          </div>
        </td>
        <td className="px-3 py-2 align-middle text-right whitespace-nowrap">
          <div className="inline-flex items-center gap-1">
            <BenchButton machineId={machine.id} port={instance.port} modelName={apiModelName(primaryModel)} />
            <CopyCurlButton curl={curl} />
          </div>
        </td>
      </tr>
    </>
  );
}

// Supervisor chip tooltips — what the classification means operationally.
// screen/tmux get warn styling: those servers die with the session and do NOT
// survive a reboot (a model server started by hand in screen is the classic case).
const SUPERVISOR_HINT: Record<string, string> = {
  pm2: 'pm2-managed — Stop here and pm2 will respawn it; restart via pm2 on the host',
  systemd: 'systemd-supervised — Stop here and systemd may respawn it (Restart=always); manage via systemctl',
  launchd: 'launchd-parented — a daemon, login item, or orphaned process (ps can’t distinguish)',
  screen: 'running inside screen — dies with the session, does NOT survive a reboot',
  tmux: 'running inside tmux — dies with the session, does NOT survive a reboot',
  docker: 'a docker container — manage via the Services page docker tab',
};

// Fires a standard prompt at this exact endpoint (machine+port pinned) and
// reports decode tok/s + TTFT. Results persist server-side and show up in the
// Benchmarks section on /analytics for cross-machine/backend comparison.
function BenchButton({ machineId, port, modelName }: { machineId: string; port: number; modelName: string }) {
  const toast = useToast();
  const [benching, setBenching] = useState(false);

  const run = async () => {
    setBenching(true);
    try {
      const res = await fetch('/api/benchmarks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelName, machineId, port }),
      });
      const d = await res.json();
      if (res.ok && d.ok) {
        toast.success(`${modelName}: ${d.tokPerS != null ? `${d.tokPerS} tok/s` : `${d.tokensOut} tokens`} · TTFT ${(d.ttftMs / 1000).toFixed(1)}s`);
      } else {
        toast.error(d.error || 'Benchmark failed');
      }
    } catch { toast.error('Benchmark request failed'); }
    finally { setBenching(false); }
  };

  return (
    <button
      onClick={run}
      disabled={benching}
      className="text-[10px] px-2 py-1 rounded-btn border border-border bg-card hover:bg-card-active transition-colors font-medium disabled:opacity-40"
      title="Run a standard-prompt benchmark against this endpoint (tok/s + time-to-first-token). Takes up to a minute or two on big models; result is saved to Analytics → Benchmarks."
    >
      {benching ? '⋯ benching' : 'Bench'}
    </button>
  );
}

function CopyCurlButton({ curl }: { curl: string }) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  return (
    <button
      onClick={async () => {
        const ok = await copyToClipboard(curl);
        if (ok) {
          setCopied(true);
          toast.success('Copied curl');
          setTimeout(() => setCopied(false), 1500);
        } else {
          toast.error('Copy failed');
        }
      }}
      className="text-[10px] px-2 py-1 rounded-btn border border-border bg-card hover:bg-card-active transition-colors font-medium"
      title="Copy a ready-to-run curl example for this endpoint."
    >
      {copied ? '✓ Copied' : 'Copy curl'}
    </button>
  );
}

// Click-to-copy text on the Serving view: an address on a machine header, or
// an endpoint's port (copies host:port, e.g. 10.0.0.4:8072). No inline
// "copy" hint: the flat table has no width to spare, so the hover background,
// tooltip and toast carry it; once copied the text turns green behind a ✓
// (not colour alone), and the toast's live region announces it.
function CopyValueButton({ value, what, title, className, children }: {
  value: string;
  /** What is copied, for the tooltip, aria-label and toast ("endpoint", "VPN address"). */
  what: string;
  title?: string;
  className?: string;
  children: React.ReactNode;
}) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        const ok = await copyToClipboard(value);
        if (ok) {
          setCopied(true);
          toast.success(`Copied ${what} ${value}`);
          setTimeout(() => setCopied(false), 1500);
        } else {
          toast.error('Copy failed');
        }
      }}
      className={clsx(
        'px-1 -mx-1 rounded-btn hover:bg-card-active transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ink',
        className,
        copied && '!text-status-ok',
      )}
      title={title ?? `Copy ${what} ${value}`}
      aria-label={`Copy ${what} ${value}`}
    >
      {copied && '✓ '}{children}
    </button>
  );
}

// One-click copy of a model id exactly as a client passes it in `model` (the
// value the curl uses), next to a name whose own click copies the gateway
// base URL + model. Shown on row/card hover and keyboard focus, always on
// touch screens (and 24px there, a finger-sized target); a ✓ once copied.
function CopyNameButton({ name }: { name: string }) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        const ok = await copyToClipboard(name);
        if (ok) {
          setCopied(true);
          toast.success(`Copied model name ${name}`);
          setTimeout(() => setCopied(false), 1500);
        } else {
          toast.error('Copy failed');
        }
      }}
      className={clsx(
        'flex-shrink-0 w-4 h-4 [@media(hover:none)]:w-6 [@media(hover:none)]:h-6 flex items-center justify-center rounded-btn hover:bg-card-active hover:text-ink transition focus:outline-none focus-visible:ring-2 focus-visible:ring-ink',
        copied ? 'text-status-ok' : 'text-ink-hint opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100',
      )}
      title={`Copy model name ${name}`}
      aria-label={`Copy model name ${name}`}
    >
      {copied ? <span className="text-[10px] leading-none">✓</span> : <CopyIcon />}
    </button>
  );
}

function MachineResourceCard({ machine }: { machine: MachineStatus }) {
  const m = machine.latestMetrics!;
  const ramPct = m.ramTotalGb > 0 ? (m.ramUsedGb / m.ramTotalGb) * 100 : 0;
  const ramBarClass =
    ramPct >= 90 ? 'bg-status-err' :
    ramPct >= 75 ? 'bg-status-warn' :
    'bg-status-ok';
  const gpuPct = m.gpuPercent;
  const gpuBarClass =
    gpuPct == null ? 'bg-border' :
    gpuPct >= 90 ? 'bg-status-err' :
    gpuPct >= 70 ? 'bg-status-warn' :
    'bg-status-info';

  return (
    <div
      className="fl-card py-1.5 px-3 flex items-center gap-3"
      title={`${machine.name} · RAM ${m.ramUsedGb.toFixed(1)}/${m.ramTotalGb.toFixed(0)}GB · GPU ${gpuPct == null ? 'n/a' : Math.round(gpuPct) + '%'}${m.gpuTempC != null ? ` · ${Math.round(m.gpuTempC)}°C` : ''}`}
    >
      <span className="led led-ok shrink-0" />
      <span className="text-[12px] font-semibold text-ink truncate flex-1 min-w-0">{machine.name}</span>
      <div className="flex items-center gap-1.5 shrink-0">
        <span className="text-[9px] uppercase tracking-wider text-ink-hint font-semibold">RAM</span>
        <div className="w-14 h-1 rounded-full bg-card-alt overflow-hidden">
          <div className={clsx('h-full', ramBarClass)} style={{ width: `${Math.min(100, ramPct)}%` }} />
        </div>
        <span className="font-mono text-[10px] text-ink-label tabular-nums w-10 text-right">{Math.round(ramPct)}%</span>
      </div>
      <div className="flex items-center gap-1.5 shrink-0">
        <span className="text-[9px] uppercase tracking-wider text-ink-hint font-semibold">GPU</span>
        <div className="w-14 h-1 rounded-full bg-card-alt overflow-hidden">
          <div className={clsx('h-full', gpuBarClass)} style={{ width: `${gpuPct == null ? 0 : Math.min(100, gpuPct)}%` }} />
        </div>
        <span className="font-mono text-[10px] text-ink-label tabular-nums w-10 text-right">
          {gpuPct == null ? '—' : `${Math.round(gpuPct)}%`}
        </span>
      </div>
    </div>
  );
}

function TypeBadge({ type, embedding }: { type: string; embedding?: boolean }) {
  // Embedding wins over text/vision: it's the operationally interesting fact
  // (different API surface, excluded from chat benchmarks + recommendations).
  if (embedding) {
    return (
      <span
        className="text-[9px] px-1.5 py-0.5 rounded font-bold uppercase tracking-wider bg-status-info-bg text-status-info"
        title="Embedding model — serves /v1/embeddings, not chat"
      >
        EMBED
      </span>
    );
  }
  return (
    <span className={clsx(
      'text-[9px] px-1.5 py-0.5 rounded font-bold uppercase tracking-wider',
      type === 'vision'
        ? 'bg-[#f3e8ff] text-[#7c3aed]'
        : 'bg-status-ok-bg text-status-ok/70',
    )}>
      {type === 'vision' ? 'VISION' : 'TEXT'}
    </span>
  );
}

function BucketDot({ bucket }: { bucket: Bucket }) {
  const cls = bucket === 'serving' ? 'led-ok' : bucket === 'available' ? 'led-info' : 'led-off';
  const label = bucket === 'serving' ? 'serving' : bucket === 'available' ? 'available' : 'cached';
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className={clsx('led', cls)} />
      <span className="text-[10px] font-mono text-ink-hint">{label}</span>
    </span>
  );
}

function formatFileSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}

/* ============ CURL ============ */

function buildCurl({ host, port, modelName, backendType }: { host: string; port: number; modelName: string; backendType?: string }): string {
  // OpenAI-compatible /v1/chat/completions works for llama.cpp, vLLM, LM Studio, and ollama
  // (ollama exposes both native /api/chat and OpenAI-shape on the same port).
  void backendType;
  const url = `http://${endpointUrl(host, port)}/v1/chat/completions`;
  const body = JSON.stringify({
    model: modelName,
    messages: [{ role: 'user', content: 'Hello' }],
    stream: false,
  });
  return `curl ${url} \\\n  -H "Content-Type: application/json" \\\n  -d '${body}'`;
}
