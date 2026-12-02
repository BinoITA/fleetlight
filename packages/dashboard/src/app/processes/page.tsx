'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import clsx from 'clsx';
import type { MachineStatus } from '@fleetlight/shared';
import { usePolling } from '@/lib/hooks';
import { sortMachines } from '@/lib/machineOrder';
import EmptyState from '@/components/EmptyState';

interface ProcessRow {
  pid: number;
  name: string;
  command: string;
  user: string;
  cpuPercent: number;
  ramMb: number;
}

interface GpuProcessRow {
  pid: number;
  name: string;
  gpuMemMb: number;
}

interface ProcessSnapshot {
  topByCpu: ProcessRow[];
  topByRam: ProcessRow[];
  topByGpu: GpuProcessRow[] | null;
  collectedAt: string;
  error?: string;
}

type SortAxis = 'cpu' | 'ram' | 'gpu';

const POLL_MS = 5_000;

async function fetchMachines(): Promise<MachineStatus[]> {
  const r = await fetch('/api/machines');
  // By name, then id (lib/machineOrder.ts).
  return r.ok ? sortMachines(await r.json()) : [];
}

export default function ProcessesPage() {
  const { data: machines } = usePolling(fetchMachines, 10_000);
  const [axis, setAxis] = useState<SortAxis>('cpu');
  const onlineMachines = useMemo(
    () => (machines ?? []).filter(m => m.status === 'online'),
    [machines],
  );

  return (
    <div className="max-w-[1600px]">
      <div className="mb-5 flex items-end justify-between">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight">Processes</h1>
          <p className="text-ink-label text-sm mt-1">
            Top consumers across each machine — refreshed every {POLL_MS / 1000}s.
          </p>
        </div>
        <div className="tab-group">
          <button onClick={() => setAxis('cpu')} className={clsx('tab', axis === 'cpu' && 'tab-active')}>CPU</button>
          <button onClick={() => setAxis('ram')} className={clsx('tab', axis === 'ram' && 'tab-active')}>RAM</button>
          <button onClick={() => setAxis('gpu')} className={clsx('tab', axis === 'gpu' && 'tab-active')}>GPU</button>
        </div>
      </div>

      {onlineMachines.length === 0 ? (
        <EmptyState title="No online machines" hint="Process tables appear when at least one agent is pushing." actionHref="/machines" actionLabel="Machines" />
      ) : (
        <div className="grid gap-4 grid-cols-1 lg:grid-cols-2 xl:grid-cols-3">
          {onlineMachines.map(m => (
            <MachineProcessesCard key={m.id} machine={m} axis={axis} />
          ))}
        </div>
      )}
    </div>
  );
}

function MachineProcessesCard({ machine, axis }: { machine: MachineStatus; axis: SortAxis }) {
  const fetcher = useCallback(async (): Promise<ProcessSnapshot | null> => {
    try {
      const r = await fetch(`/api/machines/${machine.id}/processes`);
      if (!r.ok) {
        const body = await r.json().catch(() => ({}));
        return { topByCpu: [], topByRam: [], topByGpu: null, collectedAt: new Date().toISOString(), error: body?.error || `HTTP ${r.status}` };
      }
      return await r.json();
    } catch (err) {
      return { topByCpu: [], topByRam: [], topByGpu: null, collectedAt: new Date().toISOString(), error: err instanceof Error ? err.message : String(err) };
    }
  }, [machine.id]);
  const { data, loading } = usePolling(fetcher, POLL_MS);

  return (
    <div className="fl-card p-0 overflow-hidden">
      <div className="px-4 py-2.5 border-b border-border-light flex items-center justify-between bg-card-active">
        <div className="flex items-center gap-2">
          <span className="led led-ok" />
          <span className="font-semibold text-ink text-sm">{machine.name}</span>
          <span className="font-mono text-[10px] text-ink-hint">{machine.ip}</span>
        </div>
        <span className="font-mono text-[10px] text-ink-hint">
          {data?.collectedAt ? new Date(data.collectedAt).toLocaleTimeString('en-US', { hour12: false }) : '—'}
        </span>
      </div>

      {loading && !data ? (
        <div className="p-4 text-ink-hint text-sm">Loading…</div>
      ) : data?.error ? (
        <div className="p-4 text-status-err text-xs font-mono">{data.error}</div>
      ) : (
        <ProcessList axis={axis} snapshot={data!} />
      )}
    </div>
  );
}

function ProcessList({ axis, snapshot }: { axis: SortAxis; snapshot: ProcessSnapshot }) {
  if (axis === 'gpu') {
    if (snapshot.topByGpu === null) {
      return (
        <div className="px-4 py-3 text-ink-hint text-xs italic">
          No GPU compute attribution available (nvidia-smi unsupported on this host).
        </div>
      );
    }
    if (snapshot.topByGpu.length === 0) {
      return <div className="px-4 py-3 text-ink-hint text-xs italic">No GPU processes.</div>;
    }
    const max = Math.max(...snapshot.topByGpu.map(r => r.gpuMemMb), 1);
    return (
      <div className="px-1 py-1">
        {snapshot.topByGpu.map(r => (
          <ProcessRowView
            key={r.pid}
            pid={r.pid}
            name={r.name}
            user={null}
            command={r.name}
            value={formatMb(r.gpuMemMb)}
            ratio={r.gpuMemMb / max}
            tone="info"
          />
        ))}
      </div>
    );
  }

  const rows = axis === 'cpu' ? snapshot.topByCpu : snapshot.topByRam;
  if (rows.length === 0) {
    return <div className="px-4 py-3 text-ink-hint text-xs italic">No processes reported.</div>;
  }
  const max = axis === 'cpu'
    ? Math.max(...rows.map(r => r.cpuPercent), 1)
    : Math.max(...rows.map(r => r.ramMb), 1);

  return (
    <div className="px-1 py-1">
      {rows.map(r => {
        const tone: 'ok' | 'warn' | 'err' | 'info' =
          axis === 'cpu'
            ? (r.cpuPercent >= 80 ? 'err' : r.cpuPercent >= 50 ? 'warn' : 'ok')
            : 'info';
        const value = axis === 'cpu' ? `${r.cpuPercent.toFixed(1)}%` : formatMb(r.ramMb);
        const ratio = axis === 'cpu' ? r.cpuPercent / max : r.ramMb / max;
        return (
          <ProcessRowView
            key={r.pid}
            pid={r.pid}
            name={r.name}
            user={r.user || null}
            command={r.command}
            value={value}
            ratio={ratio}
            tone={tone}
          />
        );
      })}
    </div>
  );
}

function ProcessRowView({
  pid, name, user, command, value, ratio, tone,
}: {
  pid: number;
  name: string;
  user: string | null;
  command: string;
  value: string;
  ratio: number;
  tone: 'ok' | 'warn' | 'err' | 'info';
}) {
  const barClass =
    tone === 'err' ? 'bg-status-err' :
    tone === 'warn' ? 'bg-status-warn' :
    tone === 'info' ? 'bg-status-info' :
    'bg-status-ok';

  return (
    <div
      className="flex items-center gap-2 px-2 py-1 border-b border-border/10 last:border-b-0 hover:bg-card-alt/40 rounded"
      title={command}
    >
      <span className="font-mono text-[10px] text-ink-hint w-12 shrink-0 text-right tabular-nums">{pid}</span>
      <div className="flex-1 min-w-0">
        <div className="font-mono text-[12px] text-ink truncate leading-tight">{name}</div>
        {user && (
          <div className="font-mono text-[10px] text-ink-hint truncate leading-tight">{user}</div>
        )}
      </div>
      <div className="w-12 h-1 rounded-full bg-card-alt overflow-hidden shrink-0">
        <div
          className={clsx('h-full transition-all', barClass)}
          style={{ width: `${Math.min(100, Math.max(0, ratio * 100))}%` }}
        />
      </div>
      <span className="font-mono text-[11px] text-ink w-16 shrink-0 text-right tabular-nums">{value}</span>
    </div>
  );
}

function formatMb(mb: number): string {
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${mb} MB`;
}
