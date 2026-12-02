'use client';

import { useEffect, useMemo, useState } from 'react';
import clsx from 'clsx';
import type { Port, MachineStatus } from '@fleetlight/shared';
import { useToast } from '@/components/Toast';
import { copyToClipboard } from '@/lib/copyToClipboard';
import { endpointHost, endpointUrl } from '@/lib/endpointHost';
import { isLoopback } from '@/lib/machineAddress';

interface ProbeResult { ok: boolean; ms: number; error?: string }

interface Props {
  machines: MachineStatus[];
  data: Record<string, Port[] | null>;
  search: string;
  selectedMachine: string;
}

export default function PortsTab({ machines, data, search, selectedMachine }: Props) {
  const toast = useToast();
  // Per-port probe results, keyed by `${machineId}:${port}`. Probes run on mount + on click.
  const [probes, setProbes] = useState<Record<string, ProbeResult | 'loading'>>({});

  const probe = async (machineId: string, port: number) => {
    const key = `${machineId}:${port}`;
    setProbes(p => ({ ...p, [key]: 'loading' }));
    try {
      const r = await fetch(`/api/machines/${machineId}/probe?port=${port}`);
      const d = await r.json();
      setProbes(p => ({ ...p, [key]: { ok: !!d.ok, ms: d.ms || 0, error: d.error } }));
    } catch (err) {
      setProbes(p => ({ ...p, [key]: { ok: false, ms: 0, error: (err as Error).message } }));
    }
  };

  const rows = useMemo(() => {
    const all: (Port & { machineName: string; endpoint: string; local: boolean })[] = [];
    for (const m of machines) {
      if (selectedMachine !== 'all' && m.id !== selectedMachine) continue;
      const ports = data[m.id];
      if (!ports) continue;
      // What a client dials (the VPN address first: an agent on the dashboard
      // host registers loopback); a port bound to loopback answers on the
      // machine itself only, so it keeps its bind address.
      const host = endpointHost({ vpnIp: m.vpnIp, ip: m.ip });
      for (const p of ports) {
        const local = isLoopback(p.address);
        all.push({
          ...p, machineId: m.id, machineName: m.name, local,
          endpoint: endpointUrl(local ? p.address : host, p.port),
        });
      }
    }
    const q = search.toLowerCase();
    return q
      ? all.filter(p =>
          String(p.port).includes(q) ||
          p.processName?.toLowerCase().includes(q) ||
          p.address.toLowerCase().includes(q),
        )
      : all;
  }, [machines, data, search, selectedMachine]);

  const copyAddress = async (addr: string) => {
    if (await copyToClipboard(addr)) toast.success(`Copied ${addr}`);
    else toast.error('Failed to copy');
  };

  // Auto-probe the first time we see each port, but only the top 30 to avoid spam.
  useEffect(() => {
    const top = rows.slice(0, 30);
    for (const r of top) {
      const key = `${r.machineId}:${r.port}`;
      if (probes[key] === undefined) probe(r.machineId, r.port);
    }
    // We intentionally watch rows length only — not the rows array — so we don't re-probe
    // on every poll tick. New rows added later still won't auto-probe past the initial set.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows.length]);

  return (
    <div className="fl-card p-0 overflow-hidden">
      <div className="max-h-[calc(100vh-280px)] overflow-auto">
        <table className="w-full text-[13px]">
          <thead className="sticky top-0 bg-card-active z-10">
            <tr className="border-b border-border">
              <th className="px-5 py-2.5 text-left fl-label w-7"></th>
              <th className="px-3 py-2.5 text-left fl-label">Endpoint</th>
              <th className="px-3 py-2.5 text-left fl-label">Proto</th>
              <th className="px-3 py-2.5 text-left fl-label">Process</th>
              <th className="px-3 py-2.5 text-left fl-label">PID</th>
              <th className="px-3 py-2.5 text-left fl-label">Bind</th>
              <th className="px-3 py-2.5 text-left fl-label">Machine</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-ink-hint">
                  {Object.values(data).every(v => v === null) ? 'Loading…' : 'No ports found'}
                </td>
              </tr>
            ) : rows.map((p, i) => {
              const offline = machines.find(m => m.id === p.machineId)?.status === 'offline';
              const key = `${p.machineId}:${p.port}`;
              const probeRes = probes[key];
              const dotClass =
                probeRes === 'loading' ? 'led-info animate-subtle-pulse' :
                probeRes && typeof probeRes === 'object' && probeRes.ok ? 'led-ok' :
                probeRes && typeof probeRes === 'object' ? 'led-off' :
                'led-off opacity-30';
              const probeTitle =
                probeRes === 'loading' ? 'probing…' :
                probeRes && typeof probeRes === 'object' && probeRes.ok ? `reachable · ${probeRes.ms}ms` :
                probeRes && typeof probeRes === 'object' ? `unreachable · ${probeRes.error || ''}` :
                'click to probe';
              return (
                <tr key={`${p.machineId}-${p.port}-${p.protocol}-${i}`} className={clsx('table-row border-b border-border/20', offline && 'opacity-30')}>
                  <td className="pl-5 pr-1 py-2">
                    <button
                      onClick={() => probe(p.machineId, p.port)}
                      title={probeTitle}
                      className="cursor-pointer hover:opacity-70"
                    >
                      <span className={clsx('led', dotClass)} style={{ background: probeRes && typeof probeRes === 'object' && !probeRes.ok ? '#B91C1C' : undefined }} />
                    </button>
                  </td>
                  <td className="px-3 py-2">
                    <button
                      onClick={() => copyAddress(p.endpoint)}
                      className="font-mono text-[12px] text-ink hover:text-ink-blue px-1.5 py-0.5 -mx-1.5 rounded hover:bg-card-active transition-colors flex items-center gap-1.5 group"
                      title={p.local ? `Bound to loopback — reachable on ${p.machineName} only. Click to copy host:port` : 'Click to copy host:port'}
                    >
                      <span className="metric-value">{p.endpoint}</span>
                      <span className="text-[9px] text-ink-hint opacity-0 group-hover:opacity-100 transition-opacity">copy</span>
                    </button>
                  </td>
                  <td className="px-3 py-2 text-[10px] uppercase text-ink-label font-mono">{p.protocol}</td>
                  <td className="px-3 py-2 text-xs">{p.processName || '—'}</td>
                  <td className="px-3 py-2 text-xs text-ink-hint font-mono">{p.pid || '—'}</td>
                  <td className="px-3 py-2 text-[11px] font-mono text-ink-hint">{p.address}</td>
                  <td className="px-3 py-2 text-xs">{p.machineName}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
