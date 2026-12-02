'use client';

import { useParams } from 'next/navigation';
import { usePolling, formatBytes } from '@/lib/hooks';
import MetricCard from '@/components/MetricCard';
import StatusBadge from '@/components/StatusBadge';
import { AreaChart, Area } from '@/components/charts/area-chart';
import { Grid } from '@/components/charts/grid';
import { XAxis } from '@/components/charts/x-axis';
import { YAxis } from '@/components/charts/y-axis';
import { ChartTooltip } from '@/components/charts/tooltip';
import { useEffect, useState } from 'react';
import clsx from 'clsx';
import { useToast } from '@/components/Toast';
import { machineAddress } from '@/lib/machineAddress';
import { endpointUrl } from '@/lib/endpointHost';
import { PCT_DOMAIN, dbTimestampToDate } from '@/lib/chartSeries';
import SiteChip from '@/components/SiteChip';

interface ActivityItem {
  ts: string;
  source: 'event' | 'alert';
  kind: string;
  ok: boolean;
  summary: string;
  detail?: string;
}

interface MachineDetail {
  id: string; name: string; ip: string; vpnIp?: string; lanIp?: string; port: number; user?: string; specs?: Record<string, string>;
  // The route spreads the raw row, so the site tag arrives under its column name.
  site?: string | null;
  notes?: string | null;
  bootAt?: string;
  latestMetrics?: Record<string, unknown>;
  backends: { id: number; type: string; port: number; status: string }[];
  models: { name: string; type: string; status: string }[];
}
type TimeRange = '1h' | '6h' | '24h' | '7d';

export default function MachineDetailPage() {
  const params = useParams();
  const id = params.id as string;
  const [range, setRange] = useState<TimeRange>('1h');

  const { data: machine } = usePolling(() => fetch(`/api/machines/${id}`).then(r => r.json()) as Promise<MachineDetail>, 5000);
  const { data: metricsHistory } = usePolling(() => fetch(`/api/machines/${id}/metrics?range=${range}`).then(r => r.json()) as Promise<Record<string, unknown>[]>, 10000);

  if (!machine) return <div className="text-ink-hint">Loading…</div>;

  const m = machine.latestMetrics;
  // Loopback agents (behind an SSH tunnel, or on the dashboard host) show
  // their real address; the registered one stays in the tooltip.
  const { address, vpnIp, note } = machineAddress(machine);
  const hasMetrics = !!m;
  const hasVram = m?.gpu_mem_total_gb != null && m?.gpu_mem_used_gb != null && (m.gpu_mem_total_gb as number) > 0;
  const isOnline = hasMetrics;

  const chartData = (metricsHistory || []).map((row: Record<string, unknown>) => ({
    // metrics.timestamp is SQLite CURRENT_TIMESTAMP (UTC, no Z).
    date: dbTimestampToDate(row.timestamp as string),
    // null stays null: the chart leaves a gap rather than drawing 0 %.
    gpu: row.gpu_percent as number | null,
    cpu: row.cpu_percent as number,
    netIn: row.net_in_bytes as number,
    netOut: row.net_out_bytes as number,
  }));

  const ranges: TimeRange[] = ['1h', '6h', '24h', '7d'];
  const hasGpuSeries = (metricsHistory || []).some(r => r.gpu_percent != null);
  const chartMargin = { top: 12, right: 12, bottom: 28, left: 40 };

  return (
    <div className="max-w-[1200px]">
      <div className="text-body-sm text-ink-hint mb-2">Machines / <span className="text-ink">{machine.name}</span></div>
      <div className="flex items-center gap-3 mb-5">
        <h1 className="text-page-title text-ink">{machine.name}</h1>
        <StatusBadge status={isOnline ? 'online' : 'offline'} />
        <span
          className={clsx('text-body-sm text-ink-hint', address && 'font-mono tabular-nums')}
          title={`Agent registered as ${endpointUrl(machine.ip, machine.port)}`}
        >
          {address ?? note}
        </span>
        {vpnIp && (
          <span className="font-mono text-body-sm text-status-info tabular-nums" title="VPN address">vpn · {vpnIp}</span>
        )}
        <SiteChip site={machine.site} />
        {machine.bootAt && Date.now() - new Date(machine.bootAt).getTime() < 60 * 60 * 1000 && (
          <span
            className="fl-badge bg-status-warn-bg text-status-warn"
            title={`Booted ${new Date(machine.bootAt).toLocaleString()} — login-dependent services may still be recovering`}
          >
            ↻ rebooted {Math.max(0, Math.floor((Date.now() - new Date(machine.bootAt).getTime()) / 60_000))}m ago
          </span>
        )}
      </div>

      <div className={clsx('grid gap-3 mb-5', hasVram ? 'grid-cols-6' : 'grid-cols-5')}>
        <MetricCard label="GPU USAGE" value={m?.gpu_percent != null ? `${Math.round(m.gpu_percent as number)}%` : '—'} percent={(m?.gpu_percent as number | null | undefined) ?? undefined} />
        {hasVram && (
          <MetricCard label="VRAM" value={`${(m!.gpu_mem_used_gb as number).toFixed(1)}/${(m!.gpu_mem_total_gb as number).toFixed(0)}G`} percent={((m!.gpu_mem_used_gb as number) / (m!.gpu_mem_total_gb as number)) * 100} />
        )}
        <MetricCard label="CPU USAGE" value={hasMetrics ? `${Math.round(m!.cpu_percent as number)}%` : '—'} percent={m?.cpu_percent as number | undefined} />
        <MetricCard label="RAM" value={hasMetrics ? `${(m!.ram_used_gb as number).toFixed(0)}/${(m!.ram_total_gb as number).toFixed(0)}G` : '—'} percent={hasMetrics ? ((m!.ram_used_gb as number) / (m!.ram_total_gb as number)) * 100 : undefined} />
        <MetricCard label="TEMPERATURE" value={m?.gpu_temp_c != null ? `${m.gpu_temp_c}°C` : m?.cpu_temp_c != null ? `${m.cpu_temp_c}°C` : '—'} subValue={m?.gpu_temp_c != null ? 'GPU' : m?.cpu_temp_c != null ? 'CPU' : undefined} />
        <MetricCard label="DISK" value={hasMetrics && m!.disk_used_gb != null ? `${(m!.disk_used_gb as number).toFixed(1)}/${(m!.disk_total_gb as number).toFixed(0)}G` : '—'} percent={hasMetrics && m!.disk_used_gb != null && m!.disk_total_gb != null ? ((m!.disk_used_gb as number) / (m!.disk_total_gb as number)) * 100 : undefined} />
      </div>

      <div className="grid grid-cols-2 gap-3 mb-5">
        <div className="fl-card">
          <div className="flex justify-between items-center mb-3">
            <span className="text-section-title text-ink">GPU / CPU</span>
            <div className="tab-group" style={{ padding: 2 }}>
              {ranges.map(r => (
                <button key={r} onClick={() => setRange(r)} className={clsx('tab', r === range && 'tab-active')} style={{ padding: '3px 8px', fontSize: 10 }}>{r}</button>
              ))}
            </div>
          </div>
          {chartData.length > 0 ? (
            <div className="h-[200px]">
              <AreaChart data={chartData} yDomain={PCT_DOMAIN} aspectRatio="" margin={chartMargin} className="h-full">
                <Grid horizontal numTicksRows={4} />
                {hasGpuSeries && <Area dataKey="gpu" fill="var(--chart-line-primary)" fillOpacity={0.35} strokeWidth={1.75} />}
                <Area dataKey="cpu" fill="var(--chart-3)" fillOpacity={0.3} strokeWidth={1.75} />
                <YAxis numTicks={4} formatValue={v => (v === 0 ? '' : `${+v.toFixed(1)}%`)} />
                <XAxis numTicks={5} />
                <ChartTooltip rows={pt => [
                  ...(hasGpuSeries ? [{ color: 'var(--chart-line-primary)', label: 'GPU', value: typeof pt.gpu === 'number' ? `${Math.round(pt.gpu)}%` : '—' }] : []),
                  { color: 'var(--chart-3)', label: 'CPU', value: `${Math.round(Number(pt.cpu))}%` },
                ]} />
              </AreaChart>
            </div>
          ) : <div className="h-[180px] flex items-center justify-center text-ink-hint text-body-sm">No data</div>}
        </div>

        <div className="fl-card">
          <span className="text-section-title text-ink">Network I/O</span>
          {chartData.length > 0 ? (
            <div className="h-[200px] mt-3">
              <AreaChart data={chartData} aspectRatio="" margin={{ ...chartMargin, left: 56 }} className="h-full">
                <Grid horizontal numTicksRows={4} />
                <Area dataKey="netIn" fill="var(--chart-line-primary)" fillOpacity={0.35} strokeWidth={1.75} />
                <Area dataKey="netOut" fill="var(--chart-2)" fillOpacity={0.3} strokeWidth={1.75} />
                <YAxis numTicks={4} formatValue={v => (v === 0 ? '' : formatBytes(v))} />
                <XAxis numTicks={5} />
                <ChartTooltip rows={pt => [
                  { color: 'var(--chart-line-primary)', label: 'In', value: `${formatBytes(Number(pt.netIn))}/s` },
                  { color: 'var(--chart-2)', label: 'Out', value: `${formatBytes(Number(pt.netOut))}/s` },
                ]} />
              </AreaChart>
            </div>
          ) : <div className="h-[180px] flex items-center justify-center text-ink-hint text-body-sm">No data</div>}
        </div>
      </div>

      <div className="fl-card mb-5">
        <span className="text-section-title text-ink">AI Backends</span>
        <div className="grid grid-cols-3 gap-3 mt-3">
          {machine.backends.length > 0 ? machine.backends.map(b => (
            <div key={b.id} className="border border-border-card rounded-btn p-3">
              <div className="flex justify-between items-center">
                <span className="text-body font-medium text-ink">{b.type}</span>
                <span className={clsx('fl-dot', b.status === 'running' ? 'fl-dot-service' : 'fl-dot-ok')} />
              </div>
              <div className="font-mono text-body-sm text-ink-hint mt-1">:{b.port}</div>
            </div>
          )) : <div className="text-ink-hint text-body-sm col-span-3">No backends detected</div>}
        </div>
      </div>

      <NotesCard machine={machine} />

      <ActivitySection machineId={id} />
    </div>
  );
}

/* ============ NOTES ============ */
// Operator notes (free text, informational) next to the expected endpoints.
// This is where tribal knowledge like "the shared embeddings server owns :8080"
// gets written down instead of being a thing you have to remember.

function NotesCard({ machine }: { machine: MachineDetail }) {
  const toast = useToast();
  const [notesDraft, setNotesDraft] = useState<string | null>(null); // null = not editing
  const [savingNotes, setSavingNotes] = useState(false);

  const saveNotes = async () => {
    if (notesDraft === null) return;
    setSavingNotes(true);
    try {
      const res = await fetch(`/api/machines/${machine.id}/notes`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notes: notesDraft.trim() || null }),
      });
      const d = await res.json();
      if (res.ok && d.ok) { toast.success('Notes saved'); setNotesDraft(null); }
      else toast.error(d.error || 'Save failed');
    } catch { toast.error('Save request failed'); }
    finally { setSavingNotes(false); }
  };

  const notesValue = notesDraft ?? machine.notes ?? '';
  const editingNotes = notesDraft !== null;

  return (
    <div className="grid grid-cols-2 gap-3 mb-5">
      {/* Notes */}
      <div className="fl-card">
        <div className="flex justify-between items-center mb-2">
          <span className="text-section-title text-ink">Notes</span>
          {editingNotes ? (
            <div className="flex gap-1.5">
              <button onClick={() => setNotesDraft(null)} className="text-[10px] px-2 py-1 rounded-btn border border-border hover:bg-card-active">Cancel</button>
              <button onClick={saveNotes} disabled={savingNotes} className="text-[10px] px-2 py-1 rounded-btn bg-ink text-card hover:opacity-90 disabled:opacity-40">
                {savingNotes ? '⋯' : 'Save'}
              </button>
            </div>
          ) : (
            <button onClick={() => setNotesDraft(machine.notes ?? '')} className="text-[10px] px-2 py-1 rounded-btn border border-border hover:bg-card-active">Edit</button>
          )}
        </div>
        {editingNotes ? (
          <textarea
            autoFocus
            value={notesValue}
            onChange={e => setNotesDraft(e.target.value)}
            placeholder="Anything the next operator should know about this machine…"
            className="fl-input text-xs w-full h-24 resize-none font-mono"
          />
        ) : notesValue ? (
          <div className="text-body-sm text-ink-label whitespace-pre-wrap">{notesValue}</div>
        ) : (
          <div className="text-body-sm text-ink-hint italic">No notes. Use this for things the dashboard can&apos;t know — shared workloads, quirks, do-not-touch warnings.</div>
        )}
      </div>

      <ExpectedEndpointsCard machineId={machine.id} />
    </div>
  );
}

// Desired state: endpoints that SHOULD be serving on this machine. The alert
// evaluator fires `endpoint_missing` (after its sustain window) when an
// enabled expectation has no live endpoint while the machine is online —
// catching "the model server didn't come back after the reboot" without
// anyone having to notice by hand.
function ExpectedEndpointsCard({ machineId }: { machineId: string }) {
  const toast = useToast();
  const [rows, setRows] = useState<Array<{ port: number; label: string; enabled: boolean; live: boolean }>>([]);
  // Bumped after mutations so the list reflects them immediately instead of
  // waiting out the 10s poll (usePolling has no imperative refresh).
  const [reloadKey, setReloadKey] = useState(0);
  const [port, setPort] = useState('');
  const [label, setLabel] = useState('');

  useEffect(() => {
    let cancelled = false;
    const load = () =>
      fetch(`/api/machines/${machineId}/expected`)
        .then(r => r.ok ? r.json() : [])
        .then(d => { if (!cancelled && Array.isArray(d)) setRows(d); })
        .catch(() => { /* */ });
    load();
    const t = setInterval(load, 10000);
    return () => { cancelled = true; clearInterval(t); };
  }, [machineId, reloadKey]);
  const refresh = () => setReloadKey(k => k + 1);

  const add = async () => {
    const p = parseInt(port, 10);
    const l = label.trim();
    if (!Number.isInteger(p) || !l) return;
    try {
      const res = await fetch(`/api/machines/${machineId}/expected`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ port: p, label: l }),
      });
      const d = await res.json();
      if (res.ok && d.ok) { setPort(''); setLabel(''); toast.success(`Expecting :${p}`); refresh(); }
      else toast.error(d.error || 'Save failed');
    } catch { toast.error('Save request failed'); }
  };

  const remove = async (p: number) => {
    try {
      const res = await fetch(`/api/machines/${machineId}/expected?port=${p}`, { method: 'DELETE' });
      const d = await res.json();
      if (res.ok && d.ok) { toast.success(`No longer expecting :${p}`); refresh(); }
      else toast.error(d.error || 'Delete failed');
    } catch { toast.error('Delete request failed'); }
  };

  return (
    <div className="fl-card">
      <span className="text-section-title text-ink">Expected endpoints</span>
      <div className="text-[11px] text-ink-hint mt-1 mb-2">
        Alerts when a declared endpoint isn&apos;t serving while the machine is up — catches servers that don&apos;t survive a reboot.
      </div>
      {rows.length > 0 && (
        <div className="space-y-1 mb-2">
          {rows.map(r => (
            <div key={r.port} className="flex items-center gap-2 px-2.5 py-1.5 rounded-btn border border-border bg-card">
              <span
                className={clsx('fl-dot shrink-0', r.live ? 'fl-dot-service' : 'fl-dot-err')}
                title={r.live ? 'Serving' : 'NOT serving — endpoint_missing alert will fire after the sustain window'}
              />
              <span className="font-mono text-[12px] font-semibold text-ink shrink-0">:{r.port}</span>
              <span className="text-[11px] text-ink-label truncate flex-1" title={r.label}>{r.label}</span>
              <button onClick={() => remove(r.port)} className="text-[10px] text-ink-hint hover:text-status-err shrink-0" title="Stop expecting this endpoint">✕</button>
            </div>
          ))}
        </div>
      )}
      <div className="flex items-center gap-2">
        <input
          value={port}
          onChange={e => setPort(e.target.value.replace(/\D/g, ''))}
          placeholder="port"
          inputMode="numeric"
          className="fl-input text-xs font-mono w-20"
        />
        <input
          value={label}
          onChange={e => setLabel(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') add(); }}
          placeholder="what should be serving here"
          className="fl-input text-xs flex-1"
        />
        <button
          onClick={add}
          disabled={!port || !label.trim()}
          className="text-xs px-3 py-1 rounded-btn bg-ink text-card hover:opacity-90 disabled:opacity-40"
        >
          Expect
        </button>
      </div>
    </div>
  );
}

/* ============ ACTIVITY TIMELINE ============ */
// Merged feed of events (launches, profile saves, actions) and alert firings
// for this machine, served by /api/machines/[id]/activity. Time-desc, with a
// 24h / 7d range selector mirroring the metrics chart's tab-group pattern.

type ActivityRange = '24h' | '7d';
const ACTIVITY_HOURS: Record<ActivityRange, number> = { '24h': 24, '7d': 168 };

function relativeTime(iso: string): string {
  const ms = new Date(iso).getTime();
  if (!Number.isFinite(ms)) return iso;
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const days = Math.floor(hr / 24);
  return `${days}d ago`;
}

function ActivitySection({ machineId }: { machineId: string }) {
  const [actRange, setActRange] = useState<ActivityRange>('24h');
  const hours = ACTIVITY_HOURS[actRange];
  const { data: items, loading } = usePolling(
    () => fetch(`/api/machines/${machineId}/activity?hours=${hours}`).then(r => r.ok ? r.json() : []) as Promise<ActivityItem[]>,
    15000,
  );

  const list = items ?? [];
  const actRanges: ActivityRange[] = ['24h', '7d'];

  return (
    <div className="fl-card">
      <div className="flex justify-between items-center mb-3">
        <span className="text-section-title text-ink">Activity</span>
        <div className="tab-group" style={{ padding: 2 }}>
          {actRanges.map(r => (
            <button key={r} onClick={() => setActRange(r)} className={clsx('tab', r === actRange && 'tab-active')} style={{ padding: '3px 8px', fontSize: 10 }}>{r}</button>
          ))}
        </div>
      </div>

      {loading && !items ? (
        <div className="text-ink-hint text-body-sm py-4">Loading…</div>
      ) : list.length === 0 ? (
        <div className="text-ink-hint text-body-sm py-4 italic">No activity in the last {actRange}.</div>
      ) : (
        <ul className="space-y-0">
          {list.map((item, i) => (
            <li
              key={`${item.ts}-${item.source}-${item.kind}-${i}`}
              className="flex items-start gap-2.5 py-1.5 border-b border-border/20 last:border-b-0"
            >
              <span
                className={clsx(
                  'mt-1.5 inline-block w-2 h-2 rounded-full shrink-0',
                  item.ok ? 'bg-status-ok' : 'bg-status-err',
                )}
                title={item.ok ? 'ok' : 'error'}
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-2">
                  <span
                    className={clsx(
                      'text-[9px] uppercase tracking-wider font-semibold px-1 py-0.5 rounded shrink-0',
                      item.source === 'alert'
                        ? 'bg-status-err-bg text-status-err'
                        : 'bg-card-alt text-ink-hint',
                    )}
                  >
                    {item.source}
                  </span>
                  <span className="text-body-sm text-ink truncate" title={item.summary}>{item.summary}</span>
                </div>
                {item.detail && (
                  <div className="font-mono text-[10px] text-ink-hint truncate mt-0.5" title={item.detail}>
                    {item.detail}
                  </div>
                )}
              </div>
              <span
                className="font-mono text-[10px] text-ink-hint whitespace-nowrap shrink-0 mt-0.5"
                title={new Date(item.ts).toLocaleString()}
              >
                {relativeTime(item.ts)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
