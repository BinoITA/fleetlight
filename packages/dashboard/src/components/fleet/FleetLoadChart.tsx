'use client';

import { useMemo } from 'react';
import clsx from 'clsx';
import { curveMonotoneX } from '@visx/curve';
import type { MachineStatus } from '@fleetlight/shared';
import { LineChart, Line } from '../charts/line-chart';
import { Grid } from '../charts/grid';
import { XAxis } from '../charts/x-axis';
import { YAxis } from '../charts/y-axis';
import { ChartTooltip } from '../charts/tooltip';
import EmptyState from '../EmptyState';
import { machineColor } from '@/lib/machineFit';
import { PCT_DOMAIN, clockTimeToDate, fillSeries } from '@/lib/chartSeries';
import { fleetLoad, machineSeriesFromChart, type LoadChartRow } from '@/lib/fleetView';

// The Overview's System Load for a large fleet (lib/fleetView.ts
// isCompactFleet): one line per machine stops being readable past a handful,
// so it shows the fleet's average and peak, or the five busiest machines.
// Smaller fleets keep SystemLoadChart.

export type LoadView = 'fleet' | 'top';
export const TOP_BUSIEST = 5;

interface Series { key: string; label: string; color: string; dashed: boolean; width: number; /** Legend-only suffix. */ hint?: string }

export default function FleetLoadChart({ chartData, machines, view }: { chartData: LoadChartRow[]; machines: MachineStatus[]; view: LoadView }) {
  const machineSeries = useMemo(() => machineSeriesFromChart(chartData, machines), [chartData, machines]);

  const { series, rows, note } = useMemo(() => {
    const now = new Date();
    let series: Series[];
    let raw: { time: string; values: Record<string, number | null> }[];
    let note: string;
    if (view === 'top') {
      const top = fleetLoad(machineSeries, 'top', TOP_BUSIEST);
      series = top.map(m => ({
        key: `${m.name} CPU`, label: m.name, hint: `${Math.round(m.meanCpu)}%`,
        color: machineColor(m.machineId, { variant: 'cpu' }), dashed: false, width: 1.75,
      }));
      // Every series is on the same grid (machineSeriesFromChart), so index i is one moment.
      raw = (top[0]?.points ?? []).map((p, i) => ({ time: p.time, values: Object.fromEntries(top.map(m => [`${m.name} CPU`, m.points[i]?.cpu ?? null])) }));
      note = 'CPU, ranked by recent load';
    } else {
      const load = fleetLoad(machineSeries, 'aggregate');
      const gpu = load.some(p => p.gpu != null);
      series = [
        { key: 'CPU avg', label: 'CPU avg', color: 'var(--fl-load-cpu)', dashed: false, width: 2 },
        { key: 'CPU max', label: 'CPU max', color: 'var(--fl-load-cpu)', dashed: true, width: 1.25 },
        ...(gpu ? [
          { key: 'GPU avg', label: 'GPU avg', color: 'var(--fl-load-gpu)', dashed: false, width: 2 },
          { key: 'GPU max', label: 'GPU max', color: 'var(--fl-load-gpu)', dashed: true, width: 1.25 },
        ] : []),
      ];
      const r = (v: number | undefined) => (v == null ? null : Math.round(v));
      raw = load.map(p => ({
        time: p.time,
        values: { 'CPU avg': r(p.cpu?.avg), 'CPU max': r(p.cpu?.max), 'GPU avg': r(p.gpu?.avg), 'GPU max': r(p.gpu?.max) },
      }));
      const n = machineSeries.length;
      note = `Average and max across ${n} machine${n === 1 ? '' : 's'}`;
    }
    // A line needs a number in every row; a moment without one carries the last.
    const filled = fillSeries(raw.map(p => p.values), series.map(s => s.key));
    const keys = new Set(filled.flatMap(f => Object.keys(f)));
    series = series.filter(s => keys.has(s.key));
    const rows = raw.map((p, i) => ({ date: clockTimeToDate(p.time, now), ...filled[i] }));
    return { series, rows, note };
  }, [machineSeries, view]);

  if (rows.length < 2 || series.length === 0) {
    return <div className="h-[200px] flex items-center justify-center"><EmptyState compact title="Awaiting data…" hint="The chart fills as agents push metrics (5s cadence)." /></div>;
  }

  return (
    <div>
      <div className="h-[230px]">
        {/* Keyed by view: the two views register different lines. */}
        <LineChart key={view} data={rows} yDomain={PCT_DOMAIN} aspectRatio="" margin={{ top: 12, right: 12, bottom: 28, left: 42 }} className="h-full">
          <Grid horizontal numTicksRows={4} />
          {series.map(s => (
            <Line key={s.key} dataKey={s.key} stroke={s.color} strokeWidth={s.width} fadeEdges={false} curve={curveMonotoneX}
              {...(s.dashed ? { dashFromIndex: 0, dashArray: '4,4' } : {})} />
          ))}
          <YAxis numTicks={4} formatValue={v => (v === 0 ? '' : `${+v.toFixed(1)}%`)} />
          <XAxis numTicks={5} />
          <ChartTooltip rows={pt => series.map(s => ({ color: s.color, label: s.label, value: `${pt[s.key]}%` }))} />
        </LineChart>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-2 text-[10px] text-ink-hint">
        {series.map(s => (
          <span key={s.key} className="inline-flex items-center gap-1.5">
            <svg width="14" height="4" aria-hidden><line x1="0" y1="2" x2="14" y2="2" stroke={s.color} strokeWidth="2" strokeDasharray={s.dashed ? '3 2' : undefined} /></svg>
            {s.label}
            {s.hint && <span className="font-mono tabular-nums text-ink-label">{s.hint}</span>}
          </span>
        ))}
        <span className="ml-auto">{note}</span>
      </div>
    </div>
  );
}

/** The System Load card's view switch; shown only for a large fleet. */
export function LoadViewToggle({ value, onChange }: { value: LoadView; onChange: (v: LoadView) => void }) {
  const options: { v: LoadView; label: string }[] = [
    { v: 'fleet', label: 'Fleet' },
    { v: 'top', label: `Top ${TOP_BUSIEST} busiest` },
  ];
  return (
    <div className="tab-group" role="group" aria-label="System load view" style={{ padding: 2 }}>
      {options.map(o => (
        <button
          key={o.v}
          type="button"
          aria-pressed={value === o.v}
          onClick={() => onChange(o.v)}
          className={clsx('tab focus:outline-none focus-visible:ring-2 focus-visible:ring-ink', value === o.v && 'tab-active')}
          style={{ padding: '3px 8px', fontSize: 10 }}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
