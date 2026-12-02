'use client';

import { Suspense, useEffect, useMemo, useState, useCallback } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import clsx from 'clsx';
import type {
  MachineStatus,
  Service,
  Port,
  DockerContainer,
  DockerImage,
  DockerListResult,
} from '@fleetlight/shared';
import { formatTimeAgo } from '@/lib/hooks';
import { sortMachines } from '@/lib/machineOrder';
import ServicesTab from './ServicesTab';
import PortsTab from './PortsTab';
import DockerTab from './DockerTab';
import LogPanel, { type LogTarget } from '@/components/LogPanel';
import MachineCombobox from '@/components/fleet/MachineCombobox';
import { fleetMachineOptions, wantsMachineDropdown } from '@/lib/fleetView';

type Tab = 'services' | 'ports' | 'docker';

const REFRESH_INTERVAL_MS = 30_000;

export default function ServicesPage() {
  return (
    <Suspense fallback={<div className="p-6 text-ink-hint">Loading…</div>}>
      <ServicesPageInner />
    </Suspense>
  );
}

function ServicesPageInner() {
  const searchParams = useSearchParams();
  const router = useRouter();

  const [tab, setTab] = useState<Tab>((searchParams.get('tab') as Tab) || 'services');
  const [selectedMachine, setSelectedMachine] = useState(searchParams.get('machine') || 'all');
  const [search, setSearch] = useState('');

  const [machines, setMachines] = useState<MachineStatus[]>([]);
  const [services, setServices] = useState<Record<string, Service[] | null>>({});
  const [ports, setPorts] = useState<Record<string, Port[] | null>>({});
  const [containers, setContainers] = useState<Record<string, DockerListResult<DockerContainer> | null>>({});
  const [images, setImages] = useState<Record<string, DockerListResult<DockerImage> | null>>({});
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [logTarget, setLogTarget] = useState<LogTarget | null>(null);
  const machineChoices = useMemo(() => fleetMachineOptions(machines), [machines]);

  useEffect(() => {
    const params = new URLSearchParams();
    if (tab !== 'services') params.set('tab', tab);
    if (selectedMachine !== 'all') params.set('machine', selectedMachine);
    const qs = params.toString();
    router.replace(`/services${qs ? '?' + qs : ''}`, { scroll: false });
  }, [tab, selectedMachine, router]);

  // Subscribe to the server-side fan-out stream. One connection replaces N proxy
  // round-trips per tick. Falls through to a manual fetch on Refresh click.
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
          // The fleet-wide machine order (lib/machineOrder.ts): the chips
          // and every tab's rows follow this list.
          if (data.machines) setMachines(sortMachines(data.machines));
          if (data.services) setServices(data.services);
          if (data.ports) setPorts(data.ports);
          if (data.containers) setContainers(data.containers);
          if (data.images) setImages(data.images);
          if (data.ts) setLastUpdated(new Date(data.ts));
          backoffMs = 2000;
        } catch { /* skip */ }
      };
      source.onerror = () => {
        source?.close();
        source = null;
        if (!cancelled) setTimeout(connect, backoffMs);
        backoffMs = Math.min(30_000, backoffMs * 2);
      };
    }
    connect();
    return () => { cancelled = true; source?.close(); };
  }, []);

  const fetchAll = useCallback(async () => {
    setIsRefreshing(true);
    // Manual refresh while SSE is the primary channel: re-fetch the per-tab data once.
    try {
      const ms = await fetch('/api/machines').then(r => r.ok ? r.json() : []) as MachineStatus[];
      setMachines(sortMachines(ms));
      const ids = ms.filter(m => m.status === 'online').map(m => m.id);
      const fetchOne = async <T,>(id: string, path: string): Promise<[string, T | null]> => {
        try {
          const r = await fetch(`/api/machines/${id}/${path}`);
          if (!r.ok) return [id, null];
          return [id, await r.json() as T];
        } catch { return [id, null]; }
      };
      if (tab === 'services') {
        const results = await Promise.all(ids.map(id => fetchOne<Service[]>(id, 'services')));
        setServices(Object.fromEntries(results));
      } else if (tab === 'ports') {
        const results = await Promise.all(ids.map(id => fetchOne<Port[]>(id, 'ports')));
        setPorts(Object.fromEntries(results));
      } else {
        const [cResults, iResults] = await Promise.all([
          Promise.all(ids.map(id => fetchOne<DockerListResult<DockerContainer>>(id, 'docker/containers'))),
          Promise.all(ids.map(id => fetchOne<DockerListResult<DockerImage>>(id, 'docker/images'))),
        ]);
        setContainers(Object.fromEntries(cResults));
        setImages(Object.fromEntries(iResults));
      }
      setLastUpdated(new Date());
    } finally {
      setIsRefreshing(false);
    }
  }, [tab]);

  return (
    <div className="max-w-[1400px]">
      {/* Header */}
      <div className="mb-5 animate-fade-in">
        <div className="flex items-end justify-between mb-3">
          <div>
            <h1 className="font-display text-2xl font-bold tracking-tight">Services</h1>
            <p className="text-ink-label text-sm mt-1">
              System services, ports, and containers across the fleet
            </p>
          </div>
          <button
            onClick={fetchAll}
            disabled={isRefreshing}
            className={clsx(
              'flex items-center gap-1.5 text-[11px] font-mono text-ink-label hover:text-ink',
              'px-2.5 py-1.5 rounded-btn border border-border bg-card hover:bg-card-alt transition-colors',
              isRefreshing && 'opacity-50 cursor-not-allowed',
            )}
            title="Refresh now"
          >
            <span className={clsx('inline-block', isRefreshing && 'animate-spin')}>↻</span>
            <span>{lastUpdated ? formatTimeAgo(lastUpdated.toISOString()) : 'Refresh'}</span>
          </button>
        </div>

        <div className="flex items-center gap-3 animate-slide-up">
          <div className="tab-group">
            <button
              onClick={() => setTab('services')}
              className={clsx('tab', tab === 'services' && 'tab-active')}
            >
              Services
            </button>
            <button
              onClick={() => setTab('ports')}
              className={clsx('tab', tab === 'ports' && 'tab-active')}
            >
              Ports
            </button>
            <button
              onClick={() => setTab('docker')}
              className={clsx('tab', tab === 'docker' && 'tab-active')}
            >
              Docker
            </button>
          </div>

          <div className="flex-1" />

          {/* Chips for a handful of hosts: they read at a glance, with each
           * host's status dot. More than MACHINE_CHIP_LIMIT (lib/fleetView.ts)
           * get the searchable dropdown the Overview's Running models card
           * uses, so a large fleet doesn't push the row sideways. */}
          {wantsMachineDropdown(machineChoices.length) ? (
            <MachineCombobox
              options={machineChoices}
              value={selectedMachine === 'all' ? null : selectedMachine}
              onChange={id => setSelectedMachine(id ?? 'all')}
            />
          ) : (
            <div className="flex items-center gap-1">
              <button
                onClick={() => setSelectedMachine('all')}
                className={clsx('fl-chip', selectedMachine === 'all' && 'fl-chip-active')}
              >
                All
              </button>
              {machines.map(m => (
                <button
                  key={m.id}
                  onClick={() => setSelectedMachine(m.id)}
                  className={clsx('fl-chip flex items-center gap-1.5', selectedMachine === m.id && 'fl-chip-active')}
                  title={`${m.ip} · ${m.status}`}
                >
                  <span className={clsx('fl-dot', m.status === 'online' ? 'fl-dot-service' : 'fl-dot-err')} />
                  {m.name}
                </button>
              ))}
            </div>
          )}
          <input
            type="text"
            placeholder={tab === 'ports' ? 'port, process…' : tab === 'docker' ? 'container, image…' : 'service name…'}
            value={search}
            onChange={e => setSearch(e.target.value)}
            className="bg-card border border-border rounded-btn px-3 py-1.5 text-xs text-ink w-56 focus:outline-none focus:border-focus transition-colors"
          />
        </div>
      </div>

      {/* Tab content */}
      {tab === 'services' && (
        <ServicesTab machines={machines} data={services} search={search} selectedMachine={selectedMachine} refetch={fetchAll} onOpenLogs={setLogTarget} />
      )}
      {tab === 'ports' && (
        <PortsTab machines={machines} data={ports} search={search} selectedMachine={selectedMachine} />
      )}
      {tab === 'docker' && (
        <DockerTab machines={machines} containers={containers} images={images} search={search} selectedMachine={selectedMachine} refetch={fetchAll} onOpenLogs={setLogTarget} />
      )}

      {/* Log panel overlay */}
      {logTarget && (
        <LogPanel target={logTarget} onClose={() => setLogTarget(null)} />
      )}
    </div>
  );
}
