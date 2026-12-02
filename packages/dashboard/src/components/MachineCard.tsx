'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import type { MachineStatus } from '@fleetlight/shared';
import StatusBadge from './StatusBadge';
import { AreaSparkline } from './charts/sparkline';
import { Gauge } from './charts/gauge';
import { formatTimeAgo } from '@/lib/hooks';
import { useToast } from './Toast';
import { copyToClipboard } from '@/lib/copyToClipboard';
import clsx from 'clsx';
import { machineAddress } from '@/lib/machineAddress';
import type { MachineModelCounts } from '@/lib/modelCounts';

interface MachineCardProps {
  machine: MachineStatus;
  cpuSeries?: number[];
  gpuSeries?: number[];
  /** Models running / on disk here; the footer falls back to modelCount while unknown. */
  modelCounts?: MachineModelCounts;
}

// No site chip: the Overview renders cards under site headings (lib/site.ts).
export default function MachineCard({ machine, cpuSeries, gpuSeries, modelCounts }: MachineCardProps) {
  const m = machine.latestMetrics;
  const isOffline = machine.status === 'offline';
  const toast = useToast();
  const [justCopied, setJustCopied] = useState(false);
  const { address, vpnIp, note } = machineAddress(machine);
  // NVIDIA hosts only; Macs and other unified-memory hosts report null.
  const vram = m?.gpuMemTotalGb && m.gpuMemUsedGb != null ? { used: m.gpuMemUsedGb, total: m.gpuMemTotalGb } : null;

  const accentClass = isOffline
    ? 'fl-accent-left-err'
    : machine.subStatus === 'lagging' || machine.subStatus === 'silent'
      ? 'fl-accent-left-warn'
      : '';

  const badgeStatus = machine.subStatus && machine.subStatus !== 'live'
    ? machine.subStatus
    : machine.status;

  const backendList = machine.backends.map(b => b.type).join(', ') || '—';
  // The latest metric's time; the 7-day metric cleanup removes it from a box
  // that has been off for longer, while the heartbeat time stays.
  const lastSeen = machine.lastSeen ?? machine.lastHeartbeatAt;

  const copyIp = async () => {
    if (address && await copyToClipboard(address)) {
      setJustCopied(true);
      setTimeout(() => setJustCopied(false), 1500);
    } else {
      toast.error('Clipboard blocked — copy manually');
    }
  };

  return (
    // Full height with the footer pinned, so cards in a grid row end level.
    <div className={clsx('fl-card relative h-full flex flex-col hover:bg-card-alt transition-colors', accentClass)}>
      {/* Stretched link: it covers the card (z-10, above the dimmed metrics'
          own layer) and the copy button sits on top of it (z-20), so the
          button isn't nested inside the link. The link keeps the card's box,
          so the Overview's j/k focus ring and scroll-into-view cover it all.
          It hides the tooltips under it, so it carries the two that matter:
          the name and the footer's backend list (often truncated). */}
      <Link
        href={`/machines/${machine.id}`}
        data-overview-nav
        aria-label={machine.name}
        title={machine.backends.length > 0 ? `${machine.name}\n${backendList}` : machine.name}
        className="absolute inset-0 z-10 rounded-card focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
      />
      <div className="flex justify-between items-start gap-2 mb-3">
        <div className="min-w-0">
          <div className="text-section-title text-ink truncate">{machine.name}</div>
          {address ? (
            <button
              onClick={copyIp}
              title={justCopied ? 'Copied!' : 'Click to copy IP'}
              aria-label={`Copy address ${address}`}
              className="relative z-20 font-mono text-body-sm text-ink-hint hover:text-ink mt-0.5 transition-colors tabular-nums rounded-btn focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
            >
              {address} {justCopied && <span className="text-status-ok text-[10px]">✓</span>}
            </button>
          ) : (
            <div className="text-body-sm text-ink-hint mt-0.5">{note}</div>
          )}
          {/* Always rendered, empty when there is no second line, so the
              metrics start at the same height on every card in a row. */}
          <div className="text-[10px] mt-0.5 truncate font-mono text-status-info tabular-nums">
            {vpnIp ? `vpn · ${vpnIp}` : '\u00a0'}
          </div>
        </div>
        <StatusBadge status={badgeStatus} />
      </div>

      {/* Fixed slots — CPU | GPU, RAM | DISK — so DISK never moves; VRAM
          gets its own row on NVIDIA hosts, where a resident vLLM model reads
          0 % GPU when idle and VRAM is the signal that a model is loaded. */}
      <div className={clsx('grid grid-cols-2 gap-x-5 gap-y-2 mb-3', isOffline && 'opacity-30')}>
        <MetricRow label="CPU" value={m ? `${Math.round(m.cpuPercent)}%` : '—'} percent={m?.cpuPercent} series={cpuSeries} />
        <MetricRow label="GPU" value={m?.gpuPercent != null ? `${Math.round(m.gpuPercent)}%` : '—'} percent={m?.gpuPercent ?? undefined} series={gpuSeries} />
        <MetricRow label="RAM" value={m ? `${m.ramUsedGb.toFixed(0)}/${m.ramTotalGb.toFixed(0)}G` : '—'} percent={m ? (m.ramUsedGb / m.ramTotalGb) * 100 : undefined} />
        <MetricRow label="DISK" value={m && m.diskUsedGb != null ? `${m.diskUsedGb.toFixed(0)}/${m.diskTotalGb!.toFixed(0)}G` : '—'} percent={m && m.diskUsedGb != null && m.diskTotalGb ? (m.diskUsedGb / m.diskTotalGb) * 100 : undefined} />
        {vram && (
          <MetricRow className="col-span-2" label="VRAM" value={`${vram.used.toFixed(1)}/${vram.total.toFixed(0)}G`} percent={(vram.used / vram.total) * 100} />
        )}
      </div>

      <div className="mt-auto pt-3 border-t border-border-light text-[10px] text-ink-hint">
        {isOffline ? (
          <span className="text-status-err">
            Last seen {lastSeen ? formatTimeAgo(lastSeen) : 'never'}
            {machine.subStatus === 'silent' && ' · agent silent'}
            {machine.subStatus === 'down' && ' · host unreachable'}
          </span>
        ) : machine.subStatus === 'lagging' ? (
          <span className="text-status-warn">Metrics lagging — agent may be busy</span>
        ) : (
          // "On disk" as on the ON DISK tile (lib/modelCounts.ts); modelCount
          // also counts served names and catalog entries, so it's only the
          // stand-in until /api/models has loaded.
          <div className="flex gap-1 whitespace-nowrap">
            <span className="flex-shrink-0 tabular-nums">
              {modelCounts
                ? `${modelCounts.running} running · ${modelCounts.onDisk} on disk ·`
                : `${machine.modelCount} models ·`}
            </span>
            <span className="truncate">{backendList}</span>
          </div>
        )}
      </div>
    </div>
  );
}

function MetricRow({ label, value, percent, series, className }: { label: string; value: string; percent?: number; series?: number[]; className?: string }) {
  const hasPercent = percent != null && Number.isFinite(percent);
  const critical = hasPercent && percent >= 90;
  const color = critical ? 'var(--chart-negative)' : 'var(--chart-line-primary)';
  const showSparkline = series && series.length >= 2;
  const rows = useMemo(() => (series ?? []).map((v, i) => ({ i, v })), [series]);

  // CPU/GPU history as a bklit area sparkline (not interactive: the card's
  // stretched link must stay clickable over it),
  // capacity metrics as a notched linear gauge.
  return (
    <div className={className}>
      <div className="flex items-baseline justify-between mb-1 gap-2">
        <span className="fl-label-hint" style={{ fontSize: '9px' }}>{label}</span>
        <span className="font-mono text-body-sm font-semibold text-ink tabular-nums">{value}</span>
      </div>
      {showSparkline ? (
        <AreaSparkline data={rows} dataKey="v" height={22} yDomain={[0, 100]} color={color} fill="gradient" fillOpacity={0.35} strokeWidth={1.5} endDot interactive={false} />
      ) : hasPercent ? (
        <Gauge orientation="linear" value={Math.min(100, percent)} totalNotches={28} spacing={1.5} notchCornerRadius={1} linearHeight={10} minWidth={0} activeFill={color} inactiveFill="var(--border)" inactiveFillOpacity={1} />
      ) : null}
    </div>
  );
}
