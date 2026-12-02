'use client';

// Fleet-wide identified network services, v2: one card per machine, rows
// classified (ai/app/fleet/other/system) and ranked; OS noise collapsed.
// Read-only inventory — actions live on /services. Data: agent networkScan
// via the shared SSE stream (unchanged from v1).

import { useEffect, useMemo, useState } from 'react';
import clsx from 'clsx';
import type { MachineStatus, NetworkService } from '@fleetlight/shared';
import { useToast } from '@/components/Toast';
import StatusBadge from '@/components/StatusBadge';
import { formatTimeAgo } from '@/lib/hooks';
import { endpointHost, endpointUrl } from '@/lib/endpointHost';
import {
  classifyService, humanizeName, extractModelHint,
  CATEGORY_ORDER, type ServiceCategory,
} from '@/lib/activeServices';

interface StreamPayload {
  machines?: MachineStatus[];
  networkServices?: Record<string, NetworkService[] | null>;
  priming?: boolean;
}

type Decorated = NetworkService & {
  category: ServiceCategory;
  displayName: string;
  modelHint?: string;
};

const CATEGORY_CHIP: Record<ServiceCategory, { label: string; className: string } | null> = {
  ai: { label: 'AI', className: 'bg-status-info/15 text-status-info' },
  app: { label: 'APP', className: 'bg-card-active text-ink-label' },
  fleet: { label: 'FLEET', className: 'bg-card-active text-ink-label' },
  other: null,
  system: null,
};

const SUPERVISOR_STYLE = 'text-[10px] font-mono px-1.5 py-0.5 rounded text-ink-hint border border-border';

function decorate(s: NetworkService, agentPort: number): Decorated {
  const category = classifyService(s, agentPort);
  return {
    ...s,
    category,
    displayName: humanizeName(s),
    modelHint: category === 'ai' ? extractModelHint(s.cmdline) : undefined,
  };
}

function matchesSearch(r: Decorated, q: string): boolean {
  return (
    r.displayName.toLowerCase().includes(q) ||
    r.name.toLowerCase().includes(q) ||
    (r.unit?.toLowerCase().includes(q) ?? false) ||
    (r.processName?.toLowerCase().includes(q) ?? false) ||
    (r.cmdline?.toLowerCase().includes(q) ?? false) ||
    r.ports.some(p => String(p).includes(q))
  );
}

export default function ActiveServicesPage() {
  const toast = useToast();
  const [machines, setMachines] = useState<MachineStatus[]>([]);
  const [data, setData] = useState<Record<string, NetworkService[] | null>>({});
  const [primed, setPrimed] = useState(false);
  const [search, setSearch] = useState('');
  const [systemOpen, setSystemOpen] = useState<Record<string, boolean>>({});

  useEffect(() => {
    let source: EventSource | null = null;
    let cancelled = false;
    let backoff = 2000;
    function connect() {
      if (cancelled) return;
      source = new EventSource('/api/state/stream');
      source.onmessage = e => {
        try {
          const payload = JSON.parse(e.data) as StreamPayload;
          if (payload.machines) setMachines(payload.machines);
          if (payload.networkServices && !payload.priming) {
            setData(payload.networkServices);
            setPrimed(true);
          }
          backoff = 2000;
        } catch { /* */ }
      };
      source.onerror = () => {
        source?.close();
        source = null;
        if (cancelled) return;
        setTimeout(connect, backoff);
        backoff = Math.min(backoff * 2, 30_000);
      };
    }
    connect();
    return () => { cancelled = true; source?.close(); };
  }, []);

  const q = search.trim().toLowerCase();

  // machineId → decorated rows sorted by category rank then lowest port.
  const rowsByMachine = useMemo(() => {
    const out: Record<string, Decorated[]> = {};
    for (const m of machines) {
      const list = data[m.id];
      if (!list) continue;
      const decorated = list.map(s => decorate(s, m.port));
      decorated.sort((a, b) =>
        CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category) ||
        a.ports[0] - b.ports[0]);
      out[m.id] = q ? decorated.filter(r => matchesSearch(r, q)) : decorated;
    }
    return out;
  }, [machines, data, q]);

  const stats = useMemo(() => {
    const all = Object.values(rowsByMachine).flat();
    return {
      ai: all.filter(r => r.category === 'ai').length,
      apps: all.filter(r => r.category === 'app').length,
      online: machines.filter(m => m.status === 'online').length,
      total: machines.length,
    };
  }, [rowsByMachine, machines]);

  const copyEndpoint = (endpoint: string) => {
    navigator.clipboard.writeText(endpoint).then(
      () => toast.success(`Copied ${endpoint}`),
      () => toast.error('Copy failed'),
    );
  };

  return (
    <div className="p-6 max-w-5xl">
      <div className="flex items-end justify-between mb-4 gap-4 flex-wrap">
        <div>
          <h1 className="text-lg font-semibold text-ink">Active Services</h1>
          <p className="text-[12px] text-ink-hint">
            Auto-discovered TCP services across the fleet — what serves, where, and what keeps it alive.
          </p>
        </div>
        <div className="flex items-center gap-4 text-[11px] font-mono text-ink-label">
          <span><span className="text-status-info font-semibold">{stats.ai}</span> model servers</span>
          <span><span className="text-ink font-semibold">{stats.apps}</span> apps</span>
          <span><span className="text-ink font-semibold">{stats.online}/{stats.total}</span> machines online</span>
        </div>
      </div>

      <input
        value={search}
        onChange={e => setSearch(e.target.value)}
        placeholder="Search name, unit, port, cmdline…"
        className="fl-card px-3 py-1.5 text-[13px] text-ink bg-transparent w-full max-w-md mb-4"
      />

      <div className="space-y-4">
        {machines.map(m => {
          const rows = rowsByMachine[m.id];
          const offline = m.status === 'offline';
          const needsUpdate = !offline && primed && data[m.id] === null;
          const visible = (rows ?? []).filter(r => r.category !== 'system');
          const system = (rows ?? []).filter(r => r.category === 'system');
          // Searching auto-expands matching system rows.
          const showSystem = q ? system.length > 0 : !!systemOpen[m.id];
          const exposedCount = (rows ?? []).filter(r => r.exposure === 'network').length;
          // What a client dials (the VPN address first: an agent on the
          // dashboard host registers loopback). Loopback-only services answer
          // on the machine itself, so those keep their loopback address.
          const host = endpointHost({ vpnIp: m.vpnIp, ip: m.ip });

          return (
            <section key={m.id} className={clsx('fl-card p-0 overflow-hidden', offline && 'opacity-60')}>
              <header className="flex items-center gap-3 px-5 py-3 border-b border-border bg-card-active/50">
                <StatusBadge status={offline ? 'down' : (!m.subStatus || m.subStatus === 'live' ? 'online' : m.subStatus)} />
                <h2 className="text-[14px] font-semibold text-ink">{m.name}</h2>
                <span className="text-[11px] font-mono text-ink-hint">
                  {offline
                    ? (m.lastSeen ? `last seen ${formatTimeAgo(m.lastSeen)}` : 'no data')
                    : rows
                      ? `${rows.length} services · ${exposedCount} exposed`
                      : ''}
                </span>
              </header>

              {offline ? null : needsUpdate ? (
                <div className="px-5 py-3 text-[12px] text-status-info">
                  Agent needs update — it does not expose{' '}
                  <span className="font-mono">/api/network-services</span> yet
                  (update the agent on this machine).
                </div>
              ) : !rows ? (
                <div className="px-5 py-3 text-[12px] text-ink-hint">{primed ? 'No data this tick.' : 'Loading…'}</div>
              ) : (
                <table className="w-full text-[13px]">
                  <tbody>
                    {visible.length === 0 && !showSystem && (
                      <tr><td className="px-5 py-4 text-ink-hint text-[12px]">
                        {q ? 'No matches.' : 'No non-system services.'}
                      </td></tr>
                    )}
                    {[...visible, ...(showSystem ? system : [])].map(r => {
                      const chip = CATEGORY_CHIP[r.category];
                      const muted = r.category === 'system';
                      return (
                        <tr
                          key={`${r.ports[0]}-${r.name}`}
                          className="border-b border-border/40 last:border-b-0 hover:bg-card-active/40"
                        >
                          <td className="px-5 py-2 max-w-[24rem]" title={r.cmdline}>
                            <div className="flex items-center gap-2">
                              <span className={clsx('break-all', muted ? 'text-ink-hint' : 'text-ink font-medium')}>
                                {r.displayName}
                              </span>
                              {chip && (
                                <span className={clsx('text-[10px] font-mono px-1.5 py-0.5 rounded', chip.className)}>
                                  {chip.label}
                                </span>
                              )}
                            </div>
                            {(r.modelHint || (r.unit && r.unit !== r.name && r.displayName !== r.unit)) && (
                              <div className="text-[11px] text-ink-hint font-mono break-all">
                                {r.modelHint ?? r.unit}
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2 w-24">
                            {r.supervisor && <span className={SUPERVISOR_STYLE}>{r.supervisor}</span>}
                          </td>
                          <td className="px-3 py-2">
                            <div className="flex flex-wrap gap-1 justify-end">
                              {r.ports.map(p => {
                                const local = r.exposure === 'loopback';
                                const endpoint = endpointUrl(local ? r.addresses[0] ?? '127.0.0.1' : host, p);
                                return (
                                  <button
                                    key={p}
                                    onClick={() => copyEndpoint(endpoint)}
                                    title={local ? `Copy ${endpoint} — bound to loopback, reachable on ${m.name} only` : `Copy ${endpoint}`}
                                    className="font-mono text-[12px] px-1.5 py-0.5 rounded bg-card-active text-ink hover:text-status-info transition-colors"
                                  >
                                    :{p}
                                  </button>
                                );
                              })}
                            </div>
                          </td>
                          <td className="px-3 py-2 w-20 text-right">
                            {r.exposure === 'network' && (
                              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-status-info/15 text-status-info">
                                exposed
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                    {!q && system.length > 0 && (
                      <tr>
                        <td colSpan={4} className="px-5 py-2">
                          <button
                            onClick={() => setSystemOpen(s => ({ ...s, [m.id]: !s[m.id] }))}
                            className="text-[11px] font-mono text-ink-hint hover:text-ink-label transition-colors"
                          >
                            {showSystem ? '− hide system services' : `+ ${system.length} system services`}
                          </button>
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              )}
            </section>
          );
        })}
        {machines.length === 0 && (
          <div className="fl-card px-5 py-8 text-center text-ink-hint">Loading…</div>
        )}
      </div>
    </div>
  );
}
