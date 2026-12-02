'use client';

import { Gauge } from './charts/gauge';

interface MetricCardProps {
  label: string;
  value: string;
  subValue?: string;
  percent?: number;
  hero?: boolean;
}

export default function MetricCard({ label, value, subValue, percent, hero }: MetricCardProps) {
  // null (no GPU on a Mac) or NaN means no value: no gauge, never a 0 %.
  const hasPercent = percent != null && Number.isFinite(percent);
  const critical = hasPercent && percent >= 90;

  if (hero) {
    return (
      <div className="fl-hero">
        {/* Color comes from .fl-hero .fl-label (themed) — no inline #aaa override. */}
        <div className="fl-label">{label}</div>
        <div className="fl-kpi-hero mt-1 tabular-nums">{value}</div>
        {subValue && <div className="text-body-sm text-ink-hint mt-1">{subValue}</div>}
      </div>
    );
  }

  return (
    <div className="fl-card">
      <div className="fl-label">{label}</div>
      <div className="fl-kpi-secondary mt-1">{value}</div>
      {subValue && <div className="text-body-sm text-ink-hint mt-1">{subValue}</div>}
      {/* bklit arc notch gauge with the % in the centre. */}
      {hasPercent && (
        <div className="mt-2">
          <Gauge value={Math.min(100, percent)} minWidth={0} totalNotches={30} spacing={20} notchLengthPercent={45}
            activeFill={critical ? 'var(--chart-negative)' : undefined} useGradient={!critical}
            centerValue={Math.round(percent)} suffix="%" defaultLabel="used" inactiveFillOpacity={0.4} />
        </div>
      )}
    </div>
  );
}
