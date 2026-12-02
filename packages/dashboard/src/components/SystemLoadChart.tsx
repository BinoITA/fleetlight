'use client';

import { useMemo } from 'react';
import { curveMonotoneX } from '@visx/curve';
import type { MachineStatus } from '@fleetlight/shared';
import { LineChart, Line } from './charts/line-chart';
import { Grid } from './charts/grid';
import { XAxis } from './charts/x-axis';
import { YAxis } from './charts/y-axis';
import { ChartTooltip } from './charts/tooltip';
import { machineColor } from '@/lib/machineFit';
import { PCT_DOMAIN, clockTimeToDate, fillSeries } from '@/lib/chartSeries';

type ChartPoint = { time: string } & Record<string, string | number>;

// Overview "System Load" chart (bklit): one line per machine CPU
// (solid) and GPU (dashed). Agents push at different moments, so a point
// carries only some machines; fillSeries carries each one forward (its first
// value back-filled) so every line spans the whole window.
export default function SystemLoadChart({ chartData, machines }: { chartData: ChartPoint[]; machines: MachineStatus[] }) {
  const series = useMemo(() => machines.flatMap(m => (['CPU', 'GPU'] as const)
    .map(kind => ({ key: `${m.name} ${kind}`, kind, color: machineColor(m.id, { variant: kind === 'CPU' ? 'cpu' : 'gpu' }) }))
    .filter(s => chartData.some(p => typeof p[s.key] === 'number'))), [chartData, machines]);

  const rows = useMemo(() => {
    const now = new Date();
    const filled = fillSeries(chartData, series.map(s => s.key));
    return chartData.map((p, i) => ({ date: clockTimeToDate(String(p.time), now), ...filled[i] }));
  }, [chartData, series]);

  return (
    <div>
      <div className="h-[230px]">
        <LineChart data={rows} yDomain={PCT_DOMAIN} aspectRatio="" margin={{ top: 12, right: 12, bottom: 28, left: 42 }} className="h-full">
          <Grid horizontal numTicksRows={4} />
          {series.map(s => (
            <Line key={s.key} dataKey={s.key} stroke={s.color} strokeWidth={1.75} fadeEdges={false} curve={curveMonotoneX}
              {...(s.kind === 'GPU' ? { dashFromIndex: 0, dashArray: '4,4' } : {})} />
          ))}
          <YAxis numTicks={4} formatValue={v => (v === 0 ? '' : `${+v.toFixed(1)}%`)} />
          <XAxis numTicks={5} />
          <ChartTooltip rows={pt => series.map(s => ({ color: s.color, label: s.key, value: `${pt[s.key]}%` }))} />
        </LineChart>
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 mt-2 text-[10px] text-ink-hint">
        {series.map(s => (
          <span key={s.key} className="inline-flex items-center gap-1.5">
            <svg width="14" height="4" aria-hidden><line x1="0" y1="2" x2="14" y2="2" stroke={s.color} strokeWidth="2" strokeDasharray={s.kind === 'GPU' ? '3 2' : undefined} /></svg>
            {s.key}
          </span>
        ))}
      </div>
    </div>
  );
}
