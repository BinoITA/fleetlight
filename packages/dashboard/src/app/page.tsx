'use client';

import { usePolling, formatTimeAgo } from '@/lib/hooks';
import MachineCard from '@/components/MachineCard';
import { sortMachines } from '@/lib/machineOrder';
import { groupBySite } from '@/lib/site';
import GatewayStrip from '@/components/GatewayStrip';
import IncidentStrip from '@/components/incidents/IncidentStrip';
import Link from 'next/link';
import type { MachineStatus, ModelWithMachine } from '@fleetlight/shared';
import SystemLoadChart from '@/components/SystemLoadChart';
import { mergeBackfill, trimToWindow } from '@/lib/chartSeries';
import { useState, useEffect, useMemo, useRef } from 'react';
import clsx from 'clsx';
import { useToast } from '@/components/Toast';
import { copyModelApi } from '@/lib/modelApi';
import { copyToClipboard } from '@/lib/copyToClipboard';
import { endpointHost, endpointUrl } from '@/lib/endpointHost';
import { apiModelName } from '@/lib/servedNames';
import CopyIcon from '@/components/CopyIcon';
import { groupRunningModels, splitModelLabel } from '@/lib/runningModelGroups';
import { isOnDisk, modelCountsByMachine } from '@/lib/modelCounts';
import EmptyState from '@/components/EmptyState';
import { countByState, isCompactFleet, machineHealth } from '@/lib/fleetView';
import CompactFleet from '@/components/fleet/CompactFleet';
import FleetLoadChart, { LoadViewToggle, type LoadView } from '@/components/fleet/FleetLoadChart';
import RunningModelsByModel from '@/components/fleet/RunningModelsByModel';

async function fetchModels(): Promise<ModelWithMachine[]> {
  const res = await fetch('/api/models'); return res.ok ? res.json() : [];
}

interface ActivityEvent { type: string; description: string; timestamp: string; modelName?: string; machineName?: string; }
async function fetchActivity(): Promise<ActivityEvent[]> {
  const res = await fetch('/api/activity'); return res.ok ? res.json() : [];
}

type ActivityFilter = 'all' | 'lifecycle';

// Machine cards: as many ≥300px columns as the content width fits, rather
// than viewport breakpoints — the sidebar alone moves the content by 200px,
// which left one 630px column at 960–1023px. The Running models card does the
// same with 260px columns (a list of names; 300px fit only two at 1280px).
const MACHINE_GRID = 'grid grid-cols-[repeat(auto-fill,minmax(min(100%,300px),1fr))]';


interface ChartPoint { time: string; [key: string]: number | string; }

// System Load (and the card sparklines) keep this much history: the span the
// /api/metrics/recent backfill covers.
const LOAD_WINDOW_MS = 10 * 60_000;

export default function OverviewPage() {
  // Subscribe to the dashboard's SSE state stream (the same one Services uses) for
  // machines. One persistent connection replaces a 5s poll AND stays in sync with
  // the rest of the dashboard so we don't render slightly different machine states
  // depending on which page you're on.
  const [allMachines, setMachines] = useState<MachineStatus[] | null>(null);
  // Sorted by name (lib/machineOrder.ts): the stream's byte order puts every
  // capitalised name before every lowercase one.
  const machines = useMemo(() => (allMachines ? sortMachines(allMachines) : null), [allMachines]);
  const [sseLive, setSseLive] = useState(false);
  // Initialize to "now" so the first safety-net tick at +30s doesn't fire a
  // spurious /api/machines fetch when SSE is already healthy.
  const lastSseAt = useRef(Date.now());

  useEffect(() => {
    let source: EventSource | null = null;
    let cancelled = false;
    let backoffMs = 2000;
    function connect() {
      if (cancelled) return;
      source = new EventSource('/api/state/stream');
      source.onmessage = e => {
        try {
          const data = JSON.parse(e.data);
          if (Array.isArray(data.machines)) {
            setMachines(data.machines);
            lastSseAt.current = Date.now();
            setSseLive(true);
            // First successful message after a reconnect resets the backoff —
            // without this a single early outage would leave us reconnecting
            // at 30s forever even after hours of stable connectivity.
            backoffMs = 2000;
          }
        } catch { /* skip */ }
      };
      source.onerror = () => {
        setSseLive(false);
        source?.close(); source = null;
        if (!cancelled) setTimeout(connect, backoffMs);
        backoffMs = Math.min(30_000, backoffMs * 2);
      };
    }
    // Cold-load fetch so the page isn't empty for the first SSE tick.
    fetch('/api/machines').then(r => r.ok ? r.json() : []).then(ms => {
      if (!cancelled && Array.isArray(ms)) setMachines(ms);
    }).catch(() => { /* fall through to SSE */ });
    connect();
    return () => { cancelled = true; source?.close(); };
  }, []);

  // Degraded-connection detector: no SSE message for >20s means the stream is
  // reconnect-looping (not just between ticks — healthy cadence is 5s). The
  // banner names a common cause: Chrome speaking QUIC over a VPN can silently
  // break SSE ("sections not loading") — a hint the "Reconnecting" chip
  // alone can't convey.
  const [connDegraded, setConnDegraded] = useState(false);
  const [degradedDismissed, setDegradedDismissed] = useState(false);
  useEffect(() => {
    const t = setInterval(() => {
      setConnDegraded(Date.now() - lastSseAt.current > 20_000);
    }, 5_000);
    return () => clearInterval(t);
  }, []);

  // Safety net: if SSE hasn't delivered in 30s (silent disconnect), poll once.
  useEffect(() => {
    let cancelled = false;
    const t = setInterval(async () => {
      if (Date.now() - lastSseAt.current < 30_000) return;
      try {
        const r = await fetch('/api/machines');
        if (!r.ok || cancelled) return;
        const data = await r.json();
        if (!cancelled) setMachines(data);
      } catch { /* ignore */ }
    }, 30_000);
    return () => { cancelled = true; clearInterval(t); };
  }, []);

  const loading = machines === null;

  const { data: models } = usePolling(fetchModels, 10000);
  const { data: activity } = usePolling(fetchActivity, 30000);
  const [chartData, setChartData] = useState<ChartPoint[]>([]);
  const [activityFilter, setActivityFilter] = useState<ActivityFilter>('all');

  // Vim-flavored j/k navigation between focusable Overview surfaces (health bar,
  // machine cards, running-model rows). Enter follows the focused link. We intercept
  // only when nothing else is typing — inputs/textareas/contenteditable are off-limits.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'j' && e.key !== 'k' && e.key !== 'Enter') return;
      const t = e.target as HTMLElement | null;
      if (t) {
        const tag = t.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t.isContentEditable) return;
      }
      if (e.key === 'Enter') return; // Browser handles Enter on focused <a>
      e.preventDefault();
      const targets = Array.from(document.querySelectorAll<HTMLElement>('[data-overview-nav]'));
      if (targets.length === 0) return;
      const active = document.activeElement as HTMLElement | null;
      const currentIdx = active ? targets.indexOf(active) : -1;
      const nextIdx = e.key === 'j'
        ? (currentIdx + 1) % targets.length
        : (currentIdx - 1 + targets.length) % targets.length;
      const next = targets[nextIdx];
      next?.focus({ preventScroll: false });
      next?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Backfill the System Load chart from /api/metrics/recent on mount. The
  // first live update usually lands before it, so merge it underneath rather
  // than only filling an empty chart (which dropped it, leaving seconds of history).
  useEffect(() => {
    let cancelled = false;
    fetch(`/api/metrics/recent?minutes=${LOAD_WINDOW_MS / 60_000}`)
      .then(r => r.ok ? r.json() : [])
      .then((points: ChartPoint[]) => {
        if (cancelled || !Array.isArray(points)) return;
        setChartData(prev => mergeBackfill(points, prev, new Date(), LOAD_WINDOW_MS));
      })
      .catch(() => { /* ignore — live polling will fill in */ });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!machines) return;
    setChartData(prev => {
      const point: ChartPoint = {
        time: new Date().toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      };
      for (const m of machines) {
        if (m.latestMetrics) {
          point[`${m.name} CPU`] = Math.round(m.latestMetrics.cpuPercent);
          if (m.latestMetrics.gpuPercent != null) point[`${m.name} GPU`] = Math.round(m.latestMetrics.gpuPercent);
        }
      }
      return trimToWindow([...prev, point], new Date(), LOAD_WINDOW_MS);
    });
  }, [machines]);

  const runningModels = useMemo(() => (models || []).filter(m => m.status === 'running'), [models]);
  // Per machine for the card footers; null until /api/models has loaded.
  const modelCounts = useMemo(() => (models ? modelCountsByMachine(models) : null), [models]);
  // Machine cards under site headings (lib/site.ts), like the Running models
  // card; a fleet with one site (or none) gets no heading.
  const machineSections = useMemo(() => groupBySite(machines ?? [], m => m.site), [machines]);
  // More than COMPACT_FLEET_THRESHOLD machines (lib/fleetView.ts): the
  // attention list + site tiles, fleet-wide System Load and models grouped by
  // model replace the per-machine views. Smaller fleets render as before.
  const compact = isCompactFleet(machines?.length ?? 0);
  const [loadView, setLoadView] = useState<LoadView>('fleet');
  // Online means live (lib/fleetView.ts fleetState), at every fleet size, as
  // in the sidebar: lagging machines are not counted as online.
  const onlineCount = countByState(machines ?? []).online;
  const totalModels = models?.length ?? 0;

  return (
    <div className="max-w-[1400px]">
      {/* Header */}
      <div className="flex items-end justify-between mb-5">
        <h1 className="text-page-title text-ink">Overview</h1>
        <span className={clsx('flex items-center gap-1.5 text-[10px] font-mono uppercase tracking-wider', sseLive ? 'text-status-ok' : 'text-ink-hint')}>
          <span className={clsx('fl-dot', sseLive ? 'fl-dot-service' : 'fl-dot-ok')} />
          {sseLive ? 'Live · 5s' : 'Reconnecting'}
        </span>
      </div>

      {connDegraded && !degradedDismissed && (
        <div className="fl-card fl-accent-left-warn mb-4 flex items-start gap-3 text-[12px]">
          <div className="flex-1">
            <span className="text-status-warn font-semibold">Live updates degraded</span>
            <span className="text-ink-label"> — the event stream keeps disconnecting; data falls back to 30s polling.
              On Chrome over a VPN this is often QUIC: open <span className="inline-code">chrome://flags/#enable-quic</span>,
              set it to Disabled and relaunch. Safari and the LAN URL are unaffected.</span>
          </div>
          <button onClick={() => setDegradedDismissed(true)} className="text-ink-hint hover:text-ink px-1" title="Dismiss">✕</button>
        </div>
      )}

      {machines && machines.length > 0 && <AlertRibbon machines={machines} compact={compact} />}

      {/* KPI Row: 1 hero + 2 primary + 1 secondary */}
      <div className="grid grid-cols-2 xl:grid-cols-4 gap-3 mb-5">
        {/* Hero KPI */}
        <div className="fl-hero">
          <div className="fl-label">MACHINES ONLINE</div>
          <div className="fl-kpi-hero mt-1 tabular-nums">{onlineCount}<span className="text-[18px] font-normal text-ink-muted">/{machines?.length ?? 0}</span></div>
        </div>
        {/* Primary KPIs */}
        <div className="fl-card">
          <div className="fl-label">TOTAL MODELS</div>
          <div className="fl-kpi-primary mt-1 tabular-nums">{totalModels}</div>
        </div>
        <div className="fl-card">
          <div className="fl-label">RUNNING NOW</div>
          <div className={clsx('fl-kpi-primary mt-1 tabular-nums', runningModels.length === 0 && 'text-ink-hint')}>
            {runningModels.length}
          </div>
        </div>
        {/* Secondary */}
        <div className="fl-card">
          <div className="fl-label">ON DISK</div>
          <div className="fl-kpi-secondary mt-1 tabular-nums">{(models || []).filter(isOnDisk).length}</div>
          <div className="text-[10px] text-ink-hint mt-1">GGUF + HuggingFace</div>
        </div>
      </div>

      {/* Health Bar — one row while the segments get ≥160px each, wrapping below
          that. A large fleet gets the attention list and tiles instead. */}
      {machines && machines.length > 0 && !compact && (
        <div className="flex flex-wrap gap-3 mb-5">
          {machines.map(m => <HealthSegment key={m.id} machine={m} />)}
        </div>
      )}

      {/* Open incidents + LiteLLM gateways (every site at a glance), one
          row when the content is wide enough for both without wrapping their
          text (the bases), stacked otherwise — by content width rather than a
          breakpoint, since the sidebar alone moves it by 200px. A strip with
          nothing to show renders nothing and its wrapper collapses
          (empty:hidden), so the other takes the whole row. Strips stretch so
          the one-line incident strip is as tall as the gateway cards. */}
      <div className="flex flex-wrap gap-x-3">
        <div className="grow basis-[360px] min-w-0 flex flex-col [&>*]:flex-1 empty:hidden"><IncidentStrip /></div>
        <div className="grow-[2] basis-[840px] min-w-0 flex flex-col [&>*]:flex-1 empty:hidden"><GatewayStrip /></div>
      </div>

      {/* Machine Cards */}
      {loading ? (
        <div className={clsx(MACHINE_GRID, 'gap-3 mb-5')}>
          {[1, 2, 3].map(i => <div key={i} className="fl-skeleton h-40" />)}
        </div>
      ) : compact ? (
        <CompactFleet machines={machines} />
      ) : machineSections.length > 0 ? (
        <div className="space-y-5 mb-5">
          {machineSections.map(s => (
            <div key={s.label ?? ''}>
              {s.label && <div className="fl-label-hint mb-2">{s.label}</div>}
              {/* Rows stretch, so cards in a row end level. */}
              <div className={clsx(MACHINE_GRID, 'gap-3')}>
                {s.items.map(machine => {
                  const cpuSeries = chartData
                    .map(p => p[`${machine.name} CPU`])
                    .filter((v): v is number => typeof v === 'number')
                    .slice(-30);
                  const gpuSeries = chartData
                    .map(p => p[`${machine.name} GPU`])
                    .filter((v): v is number => typeof v === 'number')
                    .slice(-30);
                  return (
                    <MachineCard
                      key={machine.id}
                      machine={machine}
                      cpuSeries={cpuSeries}
                      gpuSeries={gpuSeries}
                      modelCounts={modelCounts?.(machine.id)}
                    />
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {/* Running models */}
      {runningModels.length > 0 && (compact
        ? <RunningModelsByModel models={runningModels} />
        : <RunningModelsRow models={runningModels} />)}

      {/* Chart + Activity */}
      <div className="grid grid-cols-1 xl:grid-cols-5 gap-3">
        {/* System Load */}
        <div className="xl:col-span-3 fl-card">
          <div className="flex items-center justify-between gap-3 mb-3">
            <span className="text-section-title text-ink">System Load</span>
            {compact ? (
              <div className="flex items-center gap-3">
                <LoadViewToggle value={loadView} onChange={setLoadView} />
                <span className="fl-label-hint">LIVE · 5s</span>
              </div>
            ) : (
              <span className="fl-label-hint">LIVE · 5s</span>
            )}
          </div>
          {chartData.length > 1 ? (compact
            ? <FleetLoadChart chartData={chartData} machines={machines ?? []} view={loadView} />
            : <SystemLoadChart chartData={chartData} machines={machines ?? []} />
          ) : (
            <div className="h-[200px] flex items-center justify-center"><EmptyState compact title="Awaiting data…" hint="The chart fills as agents push metrics (5s cadence)." /></div>
          )}
        </div>

        {/* Activity Feed */}
        <div className="xl:col-span-2 fl-card">
          <div className="flex items-center justify-between">
            <span className="text-section-title text-ink">Activity</span>
            <div className="flex items-center gap-1">
              {(['all', 'lifecycle'] as ActivityFilter[]).map(f => (
                <button
                  key={f}
                  onClick={() => setActivityFilter(f)}
                  className={clsx(
                    'text-[10px] uppercase tracking-wider px-2 py-0.5 rounded-btn font-mono transition-colors',
                    activityFilter === f ? 'bg-ink text-card' : 'text-ink-hint hover:text-ink',
                  )}
                >
                  {f}
                </button>
              ))}
            </div>
          </div>
          <ActivityList events={activity || []} filter={activityFilter} />
        </div>
      </div>
    </div>
  );
}

// A large fleet lists this many degraded machines by name, then "+N more":
// the Needs attention card below has the detail.
const RIBBON_NAMES_COMPACT = 3;

function AlertRibbon({ machines, compact }: { machines: MachineStatus[]; compact: boolean }) {
  // Surface degraded state inline on Overview so it can't be missed. The bell
  // icon in the sidebar exists but is easy to ignore; an in-band ribbon at the
  // top of the page is impossible to scroll past.
  //
  // Dismissals are session-scoped — once you click ✕, the ribbon stays gone
  // until the next browser tab, OR until the set of affected machines changes
  // (so a NEW degradation always re-surfaces).
  const issues = useMemo(
    () => machines.filter(m => m.status === 'offline' || m.subStatus === 'lagging' || m.subStatus === 'silent'),
    [machines],
  );
  const signature = useMemo(
    () => issues.map(m => `${m.id}:${m.subStatus || m.status}`).sort().join('|'),
    [issues],
  );
  const [dismissedSig, setDismissedSig] = useState<string | null>(null);
  useEffect(() => {
    const stored = typeof window !== 'undefined' ? sessionStorage.getItem('fleetlight:alert-ribbon-dismissed') : null;
    if (stored) setDismissedSig(stored);
  }, []);
  const dismiss = () => {
    setDismissedSig(signature);
    try { sessionStorage.setItem('fleetlight:alert-ribbon-dismissed', signature); } catch { /* */ }
  };

  if (issues.length === 0 || dismissedSig === signature) return null;

  // Worst-case wins. Down > silent > lagging.
  const severity: 'err' | 'warn' = issues.some(m => m.status === 'offline' || m.subStatus === 'silent') ? 'err' : 'warn';
  const palette = severity === 'err'
    ? { bg: 'bg-status-err-bg', border: 'border-status-err/30', text: 'text-status-err', dot: 'fl-dot-err' }
    : { bg: 'bg-status-warn-bg', border: 'border-status-warn/30', text: 'text-status-warn', dot: 'fl-dot-warn' };

  return (
    <div className={clsx('flex items-center gap-3 px-4 py-2 mb-5 rounded-btn border', palette.bg, palette.border)}>
      <span className={clsx('fl-dot', palette.dot)} />
      <div className={clsx('flex-1 text-body-sm', palette.text)}>
        <span className="font-semibold">
          {issues.length === 1 ? issues[0].name : `${issues.length} machines`} degraded
        </span>
        <span className="text-ink-label"> · </span>
        <span className="text-ink-label">
          {(compact ? issues.slice(0, RIBBON_NAMES_COMPACT) : issues).map(m => {
            const reason = m.status === 'offline' ? (m.subStatus === 'down' ? 'host unreachable' : 'silent') : (m.subStatus === 'lagging' ? 'metrics lagging' : m.subStatus);
            return `${m.name} ${reason}`;
          }).join(' · ')}
          {compact && issues.length > RIBBON_NAMES_COMPACT && ` · +${issues.length - RIBBON_NAMES_COMPACT} more`}
        </span>
      </div>
      <Link href="/machines" className={clsx('text-[10px] font-mono uppercase tracking-wider hover:underline', palette.text)}>
        Inspect →
      </Link>
      <button
        onClick={dismiss}
        title="Dismiss until next change"
        className={clsx('text-[14px] leading-none px-1 hover:opacity-60 transition-opacity', palette.text)}
      >
        ×
      </button>
    </div>
  );
}

function RunningModelsRow({ models }: { models: ModelWithMachine[] }) {
  const toast = useToast();
  const [nameCopiedKey, setNameCopiedKey] = useState<string | null>(null);

  // Just the model id, for clients already pointed at a gateway; the row's own
  // click copies base_url + model.
  const copyName = async (key: string, name: string) => {
    if (await copyToClipboard(name)) {
      setNameCopiedKey(key);
      toast.success(`Copied model name ${name}`);
      setTimeout(() => setNameCopiedKey(k => (k === key ? null : k)), 1500);
    } else {
      toast.error('Copy failed');
    }
  };

  // Always one column per machine, grouped by site like the machine cards
  // (lib/runningModelGroups.ts, lib/site.ts), one model per line so the list
  // scans top to bottom instead of as a wall of wrapping pills.
  const sections = useMemo(() => groupBySite(groupRunningModels(models), g => g.site), [models]);

  const renderRow = (model: ModelWithMachine) => {
    // "::" because ids and names both contain "-": gpu-box + "2-x" vs gpu-box-2 + "x".
    const key = `${model.machineId}::${model.name}`;
    const label = model.displayName || model.name;
    const { base, quant } = splitModelLabel(label);
    const apiName = apiModelName(model.name);
    const nameCopied = nameCopiedKey === key;
    // The server's own host:port (lib/endpointHost.ts), in the tooltip for
    // clients that skip the gateway.
    const direct = model.backendPort > 0
      ? endpointUrl(endpointHost({ vpnIp: model.machineVpnIp, ip: model.machineIp }), model.backendPort)
      : null;
    return (
      <li key={key} data-running-pill={key} className="group relative flex items-center rounded-btn hover:bg-card-active transition-colors">
        <button
          type="button"
          onClick={() => copyModelApi(model.name, toast)}
          className="flex flex-1 min-w-0 items-center gap-2 overflow-hidden px-1.5 py-1 rounded-btn text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ink"
          title={`Copy API base URL + model id for ${label}${direct ? `\nDirect endpoint: ${direct}` : ''}`}
          data-overview-nav
        >
          <span className="fl-dot fl-dot-active" />
          {/* Quant inside the truncating span: a narrow column cuts it before the base. */}
          <span className="min-w-0 truncate text-body-sm text-ink">
            <span className="font-medium">{base}</span>
            {quant && <>{' '}<span className="ml-1 text-[10px] font-mono text-ink-hint">{quant}</span></>}
          </span>
          {model.type === 'vision' && <span className="fl-badge fl-badge-light flex-shrink-0">VIS</span>}
          {model.embedding && <span className="fl-badge fl-badge-light flex-shrink-0">EMB</span>}
          {/* Phones keep just the port: the backend name would leave the label a few letters. */}
          {/* Gives way to the Copy name button on hover / keyboard focus (devices with hover only). */}
          <span className={clsx('ml-auto pl-2 flex-shrink-0 text-[10px] font-mono text-ink-hint tabular-nums transition-opacity', '[@media(hover:hover)]:group-hover:opacity-0 [@media(hover:hover)]:group-focus-within:opacity-0', nameCopied && 'opacity-0')}>
            <span className="hidden sm:inline">{model.backendType}</span>
            {model.backendPort > 0 && ` :${model.backendPort}`}
          </span>
        </button>
        {/* Copy name: on row hover / keyboard focus it takes the place of the
            backend :port text (still in the tooltip), so it costs the label no
            width. Left out on touch screens. */}
        <button
          type="button"
          onClick={() => copyName(key, apiName)}
          title={`Copy model name ${apiName}`}
          aria-label={`Copy model name ${apiName}`}
          className={clsx(
            'absolute right-1 top-1/2 -translate-y-1/2 w-6 h-6 flex items-center justify-center rounded-btn hover:bg-card hover:text-ink transition [@media(hover:none)]:hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ink',
            nameCopied ? 'text-status-ok' : 'text-ink-hint opacity-0 group-hover:opacity-100 group-focus-within:opacity-100',
          )}
        >
          {nameCopied ? <span className="text-[10px] leading-none">✓</span> : <CopyIcon />}
        </button>
      </li>
    );
  };

  return (
    <div className="fl-card mb-5">
      <div className="flex items-center justify-between mb-3">
        <span className="fl-label">RUNNING MODELS {models.length > 0 && <span className="text-ink-hint">· {models.length}</span>}</span>
        <Link href="/models" className="text-body-sm text-ink-hint hover:text-ink">All models →</Link>
      </div>
      <div className="space-y-5">
        {sections.map(s => (
          <div key={s.label ?? ''}>
            {s.label && <div className="fl-label-hint mb-2">{s.label}</div>}
            {/* auto-fit, not auto-fill: empty tracks collapse, so a section with
                fewer machines than fit gets wider columns and long labels truncate less. */}
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,260px),1fr))] gap-x-6 gap-y-4">
              {s.items.map(g => (
                <div key={g.machineId} className="min-w-0">
                  <div className="flex items-center gap-2 px-1.5 pb-1.5 mb-1 border-b border-border-light">
                    <span className="truncate text-body-sm font-semibold text-ink">{g.machineName}</span>
                    <span className="flex-shrink-0 whitespace-nowrap text-[10px] font-mono text-ink-hint tabular-nums">· {g.models.length}</span>
                  </div>
                  <ul>{g.models.map(renderRow)}</ul>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function ActivityList({ events, filter }: { events: ActivityEvent[]; filter: ActivityFilter }) {
  // Categorise loosely — "lifecycle" catches start/stop/crash/recovery.
  // Anything else falls under "all".
  const matches = (evt: ActivityEvent) => {
    if (filter === 'all') return true;
    if (filter === 'lifecycle') return /start|stop|crash|exit|restart|recover/i.test(`${evt.type} ${evt.description}`);
    return true;
  };
  const filtered = events.filter(matches);

  return (
    <div className="mt-3">
      {filtered.length > 0 ? (
        filtered.map((evt, i) => (
          <div key={i} className="flex items-start gap-3 py-2 border-b border-border-light last:border-0">
            <span className="fl-dot fl-dot-ok mt-1" />
            <div className="flex-1 min-w-0">
              <div className="text-body-sm text-ink truncate" title={evt.description}>{evt.description}</div>
              <div className="text-[10px] text-ink-hint">{evt.machineName}</div>
            </div>
            <span className="text-[10px] text-ink-hint flex-shrink-0 tabular-nums">{evt.timestamp ? formatTimeAgo(evt.timestamp) : ''}</span>
          </div>
        ))
      ) : (
        <div className="py-8 text-center text-ink-hint text-body-sm">
          {events.length === 0 ? 'No recent activity' : `No ${filter} events in the last batch.`}
        </div>
      )}
    </div>
  );
}

function HealthSegment({ machine }: { machine: MachineStatus }) {
  const m = machine.latestMetrics;
  const isOffline = machine.status === 'offline';
  // CPU/GPU load, offline and lagging metrics; see machineHealth in lib/fleetView.ts.
  const health = machineHealth(machine);

  // Inline styles resolve CSS vars live, so these follow the theme.
  const borderColor = { ok: 'rgb(var(--fl-border))', warn: 'rgb(var(--fl-warn))', critical: 'rgb(var(--fl-err))' }[health];
  // Machine live and unloaded = service dot (green). Only warn/critical get color.
  const dotClass = { ok: 'fl-dot-service', warn: 'fl-dot-warn', critical: 'fl-dot-err' }[health];

  let metricText = isOffline ? 'OFFLINE' : '';
  if (!isOffline && m) {
    const parts = [`CPU ${Math.round(m.cpuPercent)}%`];
    if (m.gpuPercent != null) parts.push(`GPU ${Math.round(m.gpuPercent)}%`);
    metricText = parts.join(' · ');
  }

  return (
    <Link
      href={`/machines/${machine.id}`}
      className="grow basis-40 min-w-0 rounded-card focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
      data-overview-nav
    >
      {/* Name over metrics: side by side they wrapped word by word in a fifth
          of the row. The name wraps to two lines rather than truncating — two
          names can differ only at the end — with the dot on its first
          line, and the metrics line is indented to it (dot + gap). !py-2:
          .fl-card is outside Tailwind's layers, so its padding beats py-2. */}
      <div className="fl-card h-full !py-2" style={{ borderColor, borderLeftWidth: health !== 'ok' ? 3 : 1 }}>
        <div className="flex items-start gap-2">
          <span className={clsx('fl-dot mt-1.5', dotClass)} />
          <span className="min-w-0 line-clamp-2 break-words text-body-sm font-medium text-ink" title={machine.name}>{machine.name}</span>
        </div>
        <div className="pl-3.5 truncate text-[10px] font-mono text-ink-hint tabular-nums">{metricText}</div>
      </div>
    </Link>
  );
}
