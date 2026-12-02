'use client';

import Link from 'next/link';
import { useId, useMemo, useState } from 'react';
import clsx from 'clsx';
import type { ModelWithMachine } from '@fleetlight/shared';
import { useToast } from '@/components/Toast';
import { copyModelApi } from '@/lib/modelApi';
import { splitModelLabel } from '@/lib/runningModelGroups';
import {
  groupRunningByModel, machineOptions, visibleModelGroups, wantsMachineDropdown, MODEL_LIST_LIMIT,
  type MachineOption, type RunningModelGroup,
} from '@/lib/fleetView';
import MachineCombobox from './MachineCombobox';

// The Overview's RUNNING MODELS card for a large fleet (lib/fleetView.ts
// isCompactFleet): one row per model with where it runs, instead of one
// column per machine. A machine filter narrows it (chips for a few machines,
// a searchable dropdown for more), and the list shows the top models first.

export default function RunningModelsByModel({ models }: { models: ModelWithMachine[] }) {
  const toast = useToast();
  const groups = useMemo(() => groupRunningByModel(models), [models]);
  const options = useMemo(() => machineOptions(models), [models]);
  const [machineId, setMachineId] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  // A machine that stopped serving drops out of the options: back to all.
  const selected = machineId && options.some(o => o.id === machineId) ? machineId : null;
  const { shown, total, hidden } = visibleModelGroups(groups, { machineId: selected, showAll });
  const selectedName = selected ? options.find(o => o.id === selected)?.name : null;
  // Read out after the machine filter changes the list (chips or dropdown).
  const announcement = `${total} model${total === 1 ? '' : 's'} ${selectedName ? `on ${selectedName}` : 'on all machines'}`;

  const toggle = (model: string) => setExpanded(prev => {
    const next = new Set(prev);
    if (next.has(model)) next.delete(model); else next.add(model);
    return next;
  });

  return (
    <section className="fl-card mb-5" aria-labelledby="running-models-title">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 mb-3">
        <h2 id="running-models-title" className="fl-label">
          Running models {groups.length > 0 && <span className="text-ink-hint">· {groups.length}</span>}
        </h2>
        <div className="flex flex-wrap items-center gap-3">
          {options.length > 1 && (wantsMachineDropdown(options.length)
            ? <MachineCombobox options={options} value={selected} onChange={setMachineId} />
            : <MachineChips options={options} value={selected} onChange={setMachineId} />)}
          <Link href="/models" className="text-body-sm text-ink-hint hover:text-ink">All models →</Link>
        </div>
      </div>

      <p className="sr-only" role="status" aria-live="polite">{options.length > 1 ? announcement : ''}</p>

      <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,320px),1fr))] gap-x-6 gap-y-0.5">
        {shown.map(g => (
          <ModelRow
            key={g.model}
            group={g}
            open={expanded.has(g.model)}
            onToggle={() => toggle(g.model)}
            onCopy={() => copyModelApi(g.sample.name, toast)}
          />
        ))}
      </ul>

      {(hidden > 0 || (showAll && total > MODEL_LIST_LIMIT)) && (
        <button
          type="button"
          onClick={() => setShowAll(s => !s)}
          className="mt-2 px-1.5 text-[11px] text-ink-hint hover:text-ink rounded-btn focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
        >
          {showAll ? `Show top ${MODEL_LIST_LIMIT}` : `Show all ${total} models`}
        </button>
      )}
    </section>
  );
}

function ModelRow({ group, open, onToggle, onCopy }: {
  group: RunningModelGroup<ModelWithMachine>;
  open: boolean;
  onToggle: () => void;
  onCopy: () => void;
}) {
  const model = group.sample;
  const label = model.displayName || model.name;
  const { base, quant } = splitModelLabel(label);
  const listId = useId();
  const single = group.machines.length === 1 ? group.machines[0] : null;
  const port = (p: number) => (p > 0 ? ` :${p}` : '');

  return (
    <li className="min-w-0">
      <div className="flex items-center gap-2 rounded-btn hover:bg-card-active transition-colors">
        <button
          type="button"
          onClick={onCopy}
          title={`Copy API base URL + model id for ${label}`}
          data-overview-nav
          className="flex flex-1 min-w-0 items-center gap-2 px-1.5 py-1 rounded-btn text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ink"
        >
          <span className="fl-dot fl-dot-active" aria-hidden />
          <span className="min-w-0 truncate text-body-sm text-ink">
            <span className="font-medium">{base}</span>
            {quant && <>{' '}<span className="ml-1 text-[10px] font-mono text-ink-hint">{quant}</span></>}
          </span>
          {model.type === 'vision' && <span className="fl-badge fl-badge-light flex-shrink-0">VIS</span>}
          {model.embedding && <span className="fl-badge fl-badge-light flex-shrink-0">EMB</span>}
        </button>
        {single ? (
          <Link
            href={`/machines/${single.id}`}
            title={`${label} runs on ${single.name}`}
            className="flex-shrink-0 max-w-[45%] truncate pr-1.5 text-[10px] font-mono text-ink-hint hover:text-ink tabular-nums rounded-btn focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
          >
            {single.name}{port(single.port)}
          </Link>
        ) : (
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={open}
            aria-controls={listId}
            aria-label={`${label}: runs on ${group.machineCount} machine${group.machineCount === 1 ? '' : 's'}, ${open ? 'hide' : 'show'} where`}
            className="flex-shrink-0 mr-1 inline-flex items-center gap-1 rounded-badge bg-card-active px-1.5 py-0.5 text-[10px] font-mono text-ink-label hover:text-ink tabular-nums focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
          >
            ×{group.machineCount} machine{group.machineCount === 1 ? '' : 's'}
            <svg aria-hidden viewBox="0 0 10 6" className={clsx('w-2 h-1.5 transition-transform', open && 'rotate-180')}>
              <path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        )}
      </div>
      {!single && open && (
        <ul id={listId} className="ml-[18px] mb-1.5 mt-0.5 border-l border-border-light pl-2">
          {group.machines.map(p => (
            <li key={`${p.id}:${p.port}`}>
              <Link
                href={`/machines/${p.id}`}
                className="flex items-center gap-2 px-1.5 py-0.5 rounded-btn text-[11px] text-ink-label hover:text-ink hover:bg-card-active focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
              >
                <span className="min-w-0 truncate">{p.name}</span>
                <span className="ml-auto flex-shrink-0 font-mono text-[10px] text-ink-hint tabular-nums">{port(p.port).trim()}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function MachineChips({ options, value, onChange }: { options: MachineOption[]; value: string | null; onChange: (id: string | null) => void }) {
  const chip = (active: boolean) => clsx('fl-chip focus:outline-none focus-visible:ring-2 focus-visible:ring-ink', active && 'fl-chip-active');
  const style = { padding: '3px 8px', fontSize: 10 };
  return (
    <div role="group" aria-label="Filter by machine" className="flex flex-wrap items-center gap-1">
      <button type="button" aria-pressed={value === null} onClick={() => onChange(null)} className={chip(value === null)} style={style}>All</button>
      {options.map(o => (
        <button key={o.id} type="button" aria-pressed={value === o.id} onClick={() => onChange(o.id)} className={chip(value === o.id)} style={style}>
          {o.name}
        </button>
      ))}
    </div>
  );
}
