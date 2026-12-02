'use client';

import { useState, useEffect, useMemo } from 'react';
import { AreaChart as BkAreaChart, Area as BkArea } from '@/components/charts/area-chart';
import { BarChart as BkBarChart } from '@/components/charts/bar-chart';
import { Bar as BkBar } from '@/components/charts/bar';
import { BarXAxis } from '@/components/charts/bar-x-axis';
import { Grid as BkGrid } from '@/components/charts/grid';
import { XAxis as BkXAxis } from '@/components/charts/x-axis';
import { YAxis as BkYAxis } from '@/components/charts/y-axis';
import { ChartTooltip } from '@/components/charts/tooltip';
import { PCT_DOMAIN, keysWithData } from '@/lib/chartSeries';
import clsx from 'clsx';

// bklit chart margins (axis labels sit inside them).
const bkMargin = { top: 12, right: 12, bottom: 28, left: 44 };
const fmtMs = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(1)}s` : `${Math.round(v)}ms`);

// The gateway log keeps 7 days by default and the API clamps to 30.
type Range = '7' | '30';

interface GatewayStats {
  totals: {
    requests: number;
    successRate: number;
    p50DurationMs: number;
    p95DurationMs: number;
    ttfbP50Ms: number;
    ttfbP95Ms: number;
    totalBytesOut: number;
  };
  byDay: { day: string; requests: number; errors: number; p50Ms: number; p95Ms: number }[];
  byModel: { model: string; requests: number; errors: number; avgDurationMs: number; p50Ms: number; p95Ms: number; ttfbP50Ms: number; ttfbP95Ms: number }[];
  byMachine: { machineId: string | null; machineName: string; requests: number; avgDurationMs: number; errors: number }[];
  errorsByStatus: { status: number; count: number }[];
  errorsByReason: { reason: string; count: number }[];
  recentErrors: { ts: string; model: string; status: number; error: string | null }[];
  errorRateSeries: { t: number; requests: number; errors: number; errorRate: number }[];
}
const emptyGateway: GatewayStats = {
  totals: { requests: 0, successRate: 1, p50DurationMs: 0, p95DurationMs: 0, ttfbP50Ms: 0, ttfbP95Ms: 0, totalBytesOut: 0 },
  byDay: [], byModel: [], byMachine: [], errorsByStatus: [], errorsByReason: [], recentErrors: [], errorRateSeries: [],
};

interface HardwarePoint {
  t: number;
  cpuPct: number | null; gpuPct: number | null;
  ramUsedGb: number | null; ramTotalGb: number | null;
  gpuTempC: number | null; diskUsedGb: number | null; diskTotalGb: number | null;
}
interface HardwareMachine {
  machineId: string;
  machineName: string;
  points: HardwarePoint[];
  summary: { peakGpuPct: number | null; avgGpuPct: number | null; peakGpuTempC: number | null; peakRamUsedGb: number | null };
}

const chartColors = ['#16a34a', '#34d399', '#60a5fa', '#c084fc', '#fbbf24', '#f87171', '#22d3ee'];

export default function AnalyticsPage() {
  const [range, setRange] = useState<Range>('30');
  const [gatewayStats, setGatewayStats] = useState<GatewayStats>(emptyGateway);
  const [hardware, setHardware] = useState<HardwareMachine[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    // Superseded-effect guard: switching range mid-flight must not let the
    // older (slower) response land after the newer one and overwrite it.
    let cancelled = false;
    setLoading(true);
    Promise.all([
      fetch(`/api/analytics/gateway?days=${range}`).then(r => r.json()).catch(() => emptyGateway),
      fetch('/api/analytics/hardware').then(r => r.json()).catch(() => ({ machines: [] })),
    ]).then(([gateway, hw]) => {
      if (cancelled) return;
      setGatewayStats(gateway && gateway.totals ? gateway : emptyGateway);
      setHardware(hw.machines || []);
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [range]);

  const ranges: { value: Range; label: string }[] = [
    { value: '7', label: '7d' },
    { value: '30', label: '30d' },
  ];

  return (
    <div className="max-w-[1400px]">
      {/* Header */}
      <div className="flex items-end justify-between mb-6 animate-fade-in">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight">Analytics</h1>
          <p className="text-ink-label text-sm mt-1">Gateway traffic, benchmarks, and hardware utilization</p>
        </div>
        <div className="flex items-center gap-4">
          <div className="tab-group">
            {ranges.map(r => (
              <button
                key={r.value}
                onClick={() => setRange(r.value)}
                className={clsx('tab text-xs', range === r.value && 'tab-active')}
              >
                {r.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {loading ? (
        <div className="grid grid-cols-5 gap-4">
          <div className="col-span-3 skeleton h-72" />
          <div className="col-span-2 skeleton h-72" />
        </div>
      ) : (
        <>
          {/* API Gateway — usage + perf of /v1/* requests */}
          <GatewaySection stats={gatewayStats} />

          {/* Benchmarks — standard-prompt runs triggered from the Models page */}
          <BenchmarksSection />

          {/* Hardware utilization */}
          <HardwareSection machines={hardware} />
        </>
      )}
    </div>
  );
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function GatewaySection({ stats }: { stats: GatewayStats }) {
  const { totals, byDay, byModel, byMachine, errorsByStatus, errorsByReason, recentErrors, errorRateSeries } = stats;
  const errorRateData = useMemo(
    () => (errorRateSeries ?? []).map(p => ({ ...p, pct: Math.round(p.errorRate * 1000) / 10 })),
    [errorRateSeries],
  );
  // `requests` already counts the errors: stack OK + errors so the bar is the total.
  const requestRows = useMemo(() => byDay.map(d => ({ ...d, ok: Math.max(0, d.requests - d.errors) })), [byDay]);
  const latencyRows = useMemo(() => byDay.map(d => ({ ...d, date: new Date(`${d.day}T12:00:00`) })), [byDay]);
  const errorRateRows = useMemo(() => errorRateData.map(p => ({ ...p, date: new Date(p.t) })), [errorRateData]);
  const successPct = (totals.successRate * 100).toFixed(1);
  const egress = formatBytes(totals.totalBytesOut);

  return (
    <div className="fl-card p-5 mb-6 animate-slide-up" style={{ animationDelay: '200ms' }}>
      <div className="flex items-end justify-between mb-4">
        <div>
          <h2 className="font-semibold text-sm">API Gateway</h2>
          <p className="text-[10px] text-ink-hint mt-0.5">/v1/* requests via the unified inference URL</p>
        </div>
        <div className="flex gap-5">
          <StatPill label="Requests" value={formatNumber(totals.requests)} color="accent" />
          <StatPill label="Success" value={`${successPct}%`} color={totals.successRate > 0.99 ? 'ok' : 'info'} />
          <StatPill label="p50" value={`${totals.p50DurationMs}ms`} color="info" />
          <StatPill label="p95" value={`${totals.p95DurationMs}ms`} color="info" />
          <StatPill label="TTFB p50" value={`${totals.ttfbP50Ms}ms`} color="info" />
          <StatPill label="TTFB p95" value={`${totals.ttfbP95Ms}ms`} color="info" />
          <StatPill label="Egress" value={egress} color="info" />
        </div>
      </div>

      {totals.requests === 0 ? (
        <EmptyState message="No /v1/* gateway calls in this window — hit POST /v1/chat/completions to populate" />
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-5 gap-4">
          {/* Calls per day */}
          <div className="lg:col-span-3">
            <div className="fl-label text-[10px] mb-2">Requests per day · errors highlighted</div>
            <div className="h-[200px]">
              <BkBarChart data={requestRows} xDataKey="day" stacked aspectRatio="" margin={{ top: 12, right: 8, bottom: 28, left: 8 }} className="h-full">
                <BkGrid horizontal numTicksRows={4} />
                <BkBar dataKey="ok" fill="var(--chart-positive)" lineCap={4} />
                <BkBar dataKey="errors" fill="var(--chart-negative)" lineCap={4} />
                <BarXAxis />
                <ChartTooltip rows={pt => [
                  { color: 'var(--chart-positive)', label: 'Total', value: formatNumber(Number(pt.requests)) },
                  { color: 'var(--chart-negative)', label: 'Errors', value: formatNumber(Number(pt.errors)) },
                ]} />
              </BkBarChart>
            </div>
          </div>

          {/* p50 / p95 latency over time */}
          <div className="lg:col-span-2">
            <div className="fl-label text-[10px] mb-2">Latency · ms (p50, p95)</div>
            <div className="h-[200px]">
              <BkAreaChart data={latencyRows} aspectRatio="" margin={bkMargin} className="h-full">
                <BkGrid horizontal numTicksRows={4} />
                <BkArea dataKey="p50Ms" fill="var(--chart-1)" fillOpacity={0.35} showMarkers />
                <BkArea dataKey="p95Ms" fill="var(--chart-2)" fillOpacity={0.3} showMarkers />
                <BkYAxis numTicks={4} formatValue={v => (v === 0 ? '' : fmtMs(v))} />
                <BkXAxis numTicks={4} />
                <ChartTooltip rows={pt => [
                  { color: 'var(--chart-1)', label: 'p50', value: fmtMs(Number(pt.p50Ms)) },
                  { color: 'var(--chart-2)', label: 'p95', value: fmtMs(Number(pt.p95Ms)) },
                ]} />
              </BkAreaChart>
            </div>
          </div>

          {/* Error rate over time */}
          {errorRateData.length > 0 && (
            <div className="lg:col-span-5">
              <div className="fl-label text-[10px] mb-2">Error rate · % of requests with status ≥ 400</div>
              <div className="h-[120px]">
                <BkAreaChart data={errorRateRows} yDomain={PCT_DOMAIN} aspectRatio="" margin={{ ...bkMargin, top: 8 }} className="h-full">
                  <BkGrid horizontal numTicksRows={2} />
                  <BkArea dataKey="pct" fill="var(--chart-negative)" fillOpacity={0.3} showMarkers />
                  <BkYAxis numTicks={2} formatValue={v => (v === 0 ? '' : `${v}%`)} />
                  <BkXAxis numTicks={4} />
                  <ChartTooltip rows={pt => [{ color: 'var(--chart-negative)', label: 'Error rate', value: `${pt.pct}% (${pt.errors ?? 0}/${pt.requests ?? 0})` }]} />
                </BkAreaChart>
              </div>
            </div>
          )}

          {/* Top models */}
          <div className="lg:col-span-3">
            <div className="fl-label text-[10px] mb-2">Top models</div>
            <table className="w-full text-[12px]">
              <thead>
                <tr className="border-b border-border-light">
                  <th className="text-left fl-label py-1.5">Model</th>
                  <th className="text-right fl-label py-1.5">Calls</th>
                  <th className="text-right fl-label py-1.5">Errors</th>
                  <th className="text-right fl-label py-1.5">p50</th>
                  <th className="text-right fl-label py-1.5">p95</th>
                  <th className="text-right fl-label py-1.5">TTFB</th>
                </tr>
              </thead>
              <tbody>
                {byModel.map(m => (
                  <tr key={m.model} className="border-b border-border/20">
                    <td className="py-1.5 font-mono text-[11px] truncate" style={{ maxWidth: 360 }} title={m.model}>{m.model}</td>
                    <td className="py-1.5 text-right font-mono text-ink">{formatNumber(m.requests)}</td>
                    <td className={clsx('py-1.5 text-right font-mono', m.errors > 0 ? 'text-status-err' : 'text-ink-hint')}>{m.errors}</td>
                    <td className="py-1.5 text-right font-mono text-ink-label">{m.p50Ms}ms</td>
                    <td className="py-1.5 text-right font-mono text-ink-label">{m.p95Ms}ms</td>
                    <td className="py-1.5 text-right font-mono text-ink-label">{m.ttfbP50Ms}ms</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Per-machine + recent errors */}
          <div className="lg:col-span-2 flex flex-col gap-4">
            <div>
              <div className="fl-label text-[10px] mb-2">By machine</div>
              <table className="w-full text-[12px]">
                <thead>
                  <tr className="border-b border-border-light">
                    <th className="text-left fl-label py-1.5">Machine</th>
                    <th className="text-right fl-label py-1.5">Calls</th>
                    <th className="text-right fl-label py-1.5">Avg</th>
                  </tr>
                </thead>
                <tbody>
                  {byMachine.map(m => (
                    <tr key={m.machineId ?? 'none'} className="border-b border-border/20">
                      <td className="py-1.5 font-mono text-[11px] truncate" style={{ maxWidth: 200 }} title={m.machineName}>{m.machineName}</td>
                      <td className="py-1.5 text-right font-mono text-ink">{formatNumber(m.requests)}</td>
                      <td className="py-1.5 text-right font-mono text-ink-label">{m.avgDurationMs}ms</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {(errorsByStatus.length > 0 || recentErrors.length > 0) && (
              <div>
                <div className="fl-label text-[10px] mb-2">Errors</div>
                {errorsByStatus.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 mb-2">
                    {errorsByStatus.map(s => (
                      <span key={s.status} className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-card-alt text-status-err">
                        {s.status} · {s.count}
                      </span>
                    ))}
                  </div>
                )}
                {errorsByReason.length > 0 && (
                  <div className="space-y-1 mb-2">
                    {errorsByReason.map((r, i) => (
                      <div key={i} className="font-mono text-[10px] text-ink-hint flex items-baseline justify-between gap-2">
                        <span className="truncate" title={r.reason}>{r.reason}</span>
                        <span className="text-ink-label">{r.count}</span>
                      </div>
                    ))}
                  </div>
                )}
                {recentErrors.length > 0 && (
                  <div className="space-y-1 max-h-24 overflow-y-auto border-t border-border/20 pt-1.5">
                    {recentErrors.slice(0, 6).map((e, i) => (
                      <div key={i} className="font-mono text-[10px] text-ink-hint flex items-baseline gap-2">
                        <span className="text-status-err">{e.status}</span>
                        <span className="truncate" style={{ maxWidth: 160 }} title={e.model}>{e.model}</span>
                        <span className="truncate text-ink-hint" title={e.error ?? ''}>{e.error ?? '—'}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// === Sub-components ===

/* ============ BENCHMARKS ============ */
// Standard-prompt benchmark runs (Bench button on Models-page serving rows).
// Same fixed prompt every run, so numbers are comparable across machines,
// backends, and time. Latest run per endpoint+model, expandable history count.

interface BenchmarkRun {
  id: number;
  ts: string;
  model: string;
  machineName?: string;
  backend?: string;
  port?: number;
  ok: boolean;
  ttftMs?: number;
  tokensOut?: number;
  tokPerS?: number;
  error?: string;
}

function BenchmarksSection() {
  const [runs, setRuns] = useState<BenchmarkRun[]>([]);
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    fetch('/api/benchmarks?limit=200')
      .then(r => r.ok ? r.json() : [])
      .then((rows: BenchmarkRun[]) => setRuns(rows))
      .catch(() => { /* */ });
  }, []);

  // Latest run per (model, machine, backend) endpoint, plus how many runs back it.
  const latest = useMemo(() => {
    const byKey = new Map<string, { run: BenchmarkRun; count: number }>();
    for (const r of runs) { // runs arrive time-desc, so first hit per key IS the latest
      const key = `${r.model}|${r.machineName}|${r.backend}|${r.port}`;
      const entry = byKey.get(key);
      if (entry) entry.count++;
      else byKey.set(key, { run: r, count: 1 });
    }
    return Array.from(byKey.values()).sort((a, b) => (b.run.tokPerS ?? -1) - (a.run.tokPerS ?? -1));
  }, [runs]);

  const visible = showAll ? latest : latest.slice(0, 12);
  const maxTok = Math.max(...latest.map(e => e.run.tokPerS ?? 0), 1);

  if (runs.length === 0) {
    return (
      <div className="fl-card p-5 mb-6 animate-slide-up">
        <h2 className="font-semibold text-sm mb-2">Benchmarks</h2>
        <div className="text-ink-hint text-sm py-4 text-center">
          No benchmark runs yet. Use the <strong>Bench</strong> button on a serving row of the Models page —
          each run fires the same standard prompt and records decode tok/s + time-to-first-token here.
        </div>
      </div>
    );
  }

  return (
    <div className="fl-card p-5 mb-6 animate-slide-up">
      <div className="flex items-center justify-between mb-4">
        <h2 className="font-semibold text-sm">Benchmarks</h2>
        <span className="text-[10px] text-ink-hint font-mono">{runs.length} runs · standard prompt · latest per endpoint</span>
      </div>
      <table className="w-full text-[12px]">
        <thead>
          <tr className="border-b border-border">
            <th className="text-left fl-label py-1.5">Model</th>
            <th className="text-left fl-label py-1.5">Machine</th>
            <th className="text-left fl-label py-1.5">Backend</th>
            <th className="text-right fl-label py-1.5">tok/s</th>
            <th className="text-left fl-label py-1.5 pl-3 w-40"></th>
            <th className="text-right fl-label py-1.5">TTFT</th>
            <th className="text-right fl-label py-1.5">Runs</th>
            <th className="text-right fl-label py-1.5">When</th>
          </tr>
        </thead>
        <tbody>
          {visible.map(({ run, count }) => (
            <tr key={run.id} className="border-b border-border/20">
              <td className="py-1.5 font-mono text-xs text-ink truncate max-w-[260px]" title={run.model}>{run.model}</td>
              <td className="py-1.5 text-ink-label">{run.machineName ?? '—'}{run.port ? <span className="text-ink-hint font-mono text-[10px]"> :{run.port}</span> : null}</td>
              <td className="py-1.5 font-mono text-[10px] text-ink-hint">{run.backend ?? '—'}</td>
              {run.ok ? (
                <>
                  <td className="py-1.5 text-right font-mono text-ink font-semibold">{run.tokPerS ?? '—'}</td>
                  <td className="py-1.5 pl-3">
                    <div className="progress-track h-1.5">
                      <div className="progress-fill bg-accent h-full" style={{ width: `${((run.tokPerS ?? 0) / maxTok) * 100}%` }} />
                    </div>
                  </td>
                  <td className="py-1.5 text-right font-mono text-ink-label">{run.ttftMs != null ? `${(run.ttftMs / 1000).toFixed(1)}s` : '—'}</td>
                </>
              ) : (
                <td colSpan={3} className="py-1.5 text-right font-mono text-[10px] text-status-err truncate max-w-[200px]" title={run.error}>
                  failed · {run.error ?? 'unknown'}
                </td>
              )}
              <td className="py-1.5 text-right font-mono text-ink-hint">{count}</td>
              <td className="py-1.5 text-right font-mono text-[10px] text-ink-hint whitespace-nowrap" title={new Date(run.ts).toLocaleString()}>
                {new Date(run.ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {latest.length > 12 && (
        <button onClick={() => setShowAll(v => !v)} className="mt-2 text-[11px] text-status-info hover:underline">
          {showAll ? 'Show less' : `Show all ${latest.length} endpoints`}
        </button>
      )}
    </div>
  );
}

function StatPill({ label, value, color }: { label: string; value: string; color: 'accent' | 'info' | 'ok' }) {
  const textColor = { accent: 'text-ink', info: 'text-status-info', ok: 'text-status-ok' }[color];
  return (
    <div className="text-right">
      <div className={clsx('metric-value text-lg', textColor)}>{value}</div>
      <div className="fl-label text-[9px]">{label}</div>
    </div>
  );
}

function EmptyState({ message = 'No data for this period' }: { message?: string }) {
  return (
    <div className="h-[250px] flex items-center justify-center text-ink-hint text-sm">
      <div className="text-center">
        <div className="text-2xl mb-2 opacity-30">◇</div>
        {message}
      </div>
    </div>
  );
}

type HwMetric = 'gpuPct' | 'cpuPct' | 'ram' | 'gpuTempC' | 'disk';

const HW_METRICS: { key: HwMetric; label: string; unit: string }[] = [
  { key: 'gpuPct', label: 'GPU %', unit: '%' },
  { key: 'cpuPct', label: 'CPU %', unit: '%' },
  { key: 'ram', label: 'RAM', unit: '%' },
  { key: 'gpuTempC', label: 'GPU °C', unit: '°C' },
  { key: 'disk', label: 'Disk', unit: '%' },
];

// Map a raw point to the selected metric's display value. RAM/Disk render as
// used/total percentage; everything else is the raw field.
function hwValue(p: HardwarePoint, metric: HwMetric): number | null {
  switch (metric) {
    case 'ram':
      return p.ramTotalGb && p.ramUsedGb != null ? Math.round((p.ramUsedGb / p.ramTotalGb) * 1000) / 10 : null;
    case 'disk':
      return p.diskTotalGb && p.diskUsedGb != null ? Math.round((p.diskUsedGb / p.diskTotalGb) * 1000) / 10 : null;
    case 'gpuPct': return p.gpuPct;
    case 'cpuPct': return p.cpuPct;
    case 'gpuTempC': return p.gpuTempC;
  }
}

function HardwareSection({ machines }: { machines: HardwareMachine[] }) {
  const [metric, setMetric] = useState<HwMetric>('gpuPct');
  const unit = HW_METRICS.find(m => m.key === metric)!.unit;

  // Build a unified time axis: one row per bucket timestamp, one column per machine.
  const chartData = useMemo(() => {
    const byT = new Map<number, Record<string, number | null> & { t: number }>();
    for (const m of machines) {
      for (const p of m.points) {
        const row = byT.get(p.t) ?? { t: p.t };
        row[m.machineId] = hwValue(p, metric);
        byT.set(p.t, row);
      }
    }
    return Array.from(byT.values()).sort((a, b) => a.t - b.t);
  }, [machines, metric]);

  // Raw values: a bucket without a sample is a gap (the vendored Area skips
  // non-numbers), and a machine with no value for this metric at all (Macs on
  // GPU % / °C) is left out instead of drawn as a 0 line.
  const shownMachines = useMemo(() => {
    const ids = new Set(keysWithData(chartData, machines.map(m => m.machineId)));
    return machines.filter(m => ids.has(m.machineId));
  }, [chartData, machines]);
  const hwRows = useMemo(() => chartData.map(r => ({ ...r, date: new Date(r.t) })), [chartData]);
  // Distinct colours by position in the API's machine list (stable across the
  // metric tabs); machineColor's hashed hues put three machines in near-identical purples.
  const hwColor = (machineId: string) => {
    const i = machines.findIndex(m => m.machineId === machineId);
    return chartColors[Math.max(0, i) % chartColors.length];
  };

  return (
    <div className="fl-card p-5 mb-6 animate-slide-up" style={{ animationDelay: '220ms' }}>
      <div className="flex items-end justify-between mb-4">
        <div>
          <h2 className="font-semibold text-sm">Hardware Utilization</h2>
          <p className="text-[10px] text-ink-hint mt-0.5">Per-machine, 15-min buckets · last 7 days</p>
        </div>
        <div className="tab-group">
          {HW_METRICS.map(m => (
            <button key={m.key} onClick={() => setMetric(m.key)} className={clsx('tab text-xs', metric === m.key && 'tab-active')}>
              {m.label}
            </button>
          ))}
        </div>
      </div>

      {machines.length === 0 ? (
        <EmptyState message="No hardware metrics in the last 7 days" />
      ) : (
        <>
          <div className="h-[260px]">
            <BkAreaChart data={hwRows} yDomain={unit === '%' ? PCT_DOMAIN : undefined} aspectRatio="" margin={bkMargin} className="h-full">
              <BkGrid horizontal numTicksRows={4} />
              {shownMachines.map(m => (
                <BkArea key={m.machineId} dataKey={m.machineId} fill={hwColor(m.machineId)} fillOpacity={0.25} strokeWidth={1.5} />
              ))}
              <BkYAxis numTicks={4} formatValue={v => (v === 0 ? '' : `${+v.toFixed(1)}${unit}`)} />
              <BkXAxis numTicks={7} />
              <ChartTooltip rows={pt => shownMachines.map(m => {
                const v = pt[m.machineId];
                return { color: hwColor(m.machineId), label: m.machineName, value: typeof v === 'number' ? `${v}${unit}` : '—' };
              })} />
            </BkAreaChart>
          </div>
          <div className="flex flex-wrap gap-x-6 gap-y-1 mt-3">
            {machines.map(m => (
              <div key={m.machineId} className="flex items-center gap-2">
                <span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: hwColor(m.machineId) }} />
                <span className="font-mono text-[10px] text-ink-label">{m.machineName}</span>
                <span className="font-mono text-[10px] text-ink-hint">
                  peak GPU {m.summary.peakGpuPct ?? '—'}% · {m.summary.peakGpuTempC ?? '—'}°C
                </span>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}
