'use client';

import { useMemo, useState } from 'react';
import clsx from 'clsx';
import type { DockerContainer, DockerImage, DockerListResult, MachineStatus } from '@fleetlight/shared';
import type { LogTarget } from '@/components/LogPanel';
import StatusBadge from '@/components/StatusBadge';
import { useActionRunner } from './useActionRunner';

type SubTab = 'containers' | 'images';

interface Props {
  machines: MachineStatus[];
  containers: Record<string, DockerListResult<DockerContainer> | null>;
  images: Record<string, DockerListResult<DockerImage> | null>;
  search: string;
  selectedMachine: string;
  refetch: () => void;
  onOpenLogs?: (target: LogTarget) => void;
}

export default function DockerTab({ machines, containers, images, search, selectedMachine, refetch, onOpenLogs }: Props) {
  const [subTab, setSubTab] = useState<SubTab>('containers');
  const { run, runningKey } = useActionRunner(refetch);

  // Surface machines where Docker isn't installed/running as a single banner instead of per-row noise.
  const unavailable = useMemo(() => {
    const source = subTab === 'containers' ? containers : images;
    return machines
      .filter(m => (selectedMachine === 'all' || m.id === selectedMachine) && source[m.id] && !source[m.id]!.available)
      .map(m => m.name);
  }, [machines, containers, images, subTab, selectedMachine]);

  return (
    <div>
      <div className="flex items-center justify-between mb-3 gap-2">
        <div className="tab-group">
          <button
            onClick={() => setSubTab('containers')}
            className={clsx('tab', subTab === 'containers' && 'tab-active')}
          >
            Containers
          </button>
          <button
            onClick={() => setSubTab('images')}
            className={clsx('tab', subTab === 'images' && 'tab-active')}
          >
            Images
          </button>
        </div>
      </div>

      {unavailable.length > 0 && (
        <div className="mb-3 px-3 py-1.5 rounded-btn border border-border bg-card-alt text-[10px] text-ink-hint italic flex items-center gap-2">
          <span className="font-mono">ⓘ</span>
          Docker not available on: <span className="font-mono text-ink-label">{unavailable.join(', ')}</span>
        </div>
      )}

      {subTab === 'containers' ? (
        <ContainersTable
          machines={machines}
          data={containers}
          search={search}
          selectedMachine={selectedMachine}
          run={run}
          runningKey={runningKey}
          onOpenLogs={onOpenLogs}
        />
      ) : (
        <ImagesTable
          machines={machines}
          data={images}
          search={search}
          selectedMachine={selectedMachine}
        />
      )}
    </div>
  );
}

function ContainersTable({
  machines, data, search, selectedMachine, run, runningKey, onOpenLogs,
}: {
  machines: MachineStatus[];
  data: Record<string, DockerListResult<DockerContainer> | null>;
  search: string;
  selectedMachine: string;
  run: ReturnType<typeof useActionRunner>['run'];
  runningKey: string | null;
  onOpenLogs?: (target: LogTarget) => void;
}) {
  // Optimistic UI: override status / hide-state per `${machineId}:${id}` while an action is in flight.
  const [statusOverrides, setStatusOverrides] = useState<Record<string, DockerContainer['status']>>({});
  // Multi-select for bulk actions. Keys are `${machineId}:${id}`.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const toggleSelect = (key: string) => setSelected(s => {
    const next = new Set(s);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  const clearSelection = () => setSelected(new Set());
  const setStatus = (key: string, status: DockerContainer['status']) =>
    setStatusOverrides(s => ({ ...s, [key]: status }));
  const clearStatus = (key: string) =>
    setStatusOverrides(s => { const next = { ...s }; delete next[key]; return next; });

  const rows = useMemo(() => {
    const all: (DockerContainer & { machineName: string })[] = [];
    for (const m of machines) {
      if (selectedMachine !== 'all' && m.id !== selectedMachine) continue;
      const r = data[m.id];
      if (!r || !r.available) continue;
      for (const c of r.items) {
        const key = `${m.id}:${c.id}`;
        const overriddenStatus = statusOverrides[key] ?? c.status;
        all.push({ ...c, status: overriddenStatus, machineName: m.name });
      }
    }
    const q = search.toLowerCase();
    return q ? all.filter(r => r.name.toLowerCase().includes(q) || r.image.toLowerCase().includes(q)) : all;
  }, [machines, data, search, selectedMachine, statusOverrides]);

  const visibleKeys = useMemo(() => rows.map(r => `${r.machineId}:${r.id}`), [rows]);
  const allSelected = visibleKeys.length > 0 && visibleKeys.every(k => selected.has(k));
  const toggleSelectAll = () => {
    if (allSelected) clearSelection();
    else setSelected(new Set(visibleKeys));
  };

  // Bulk-runner: fan out one action across the selected rows, applying the same
  // optimistic patch + rollback per row that single-row actions would.
  const runBulk = (action: 'start' | 'stop' | 'restart') => {
    if (selected.size === 0) return;

    const optimisticStatus: DockerContainer['status'] = action === 'stop' ? 'exited' : 'running';

    for (const key of Array.from(selected)) {
      const [machineId, containerId] = key.split(':', 2);
      const row = rows.find(r => r.machineId === machineId && r.id === containerId);
      const machine = row ? { id: machineId, name: row.machineName } : { id: machineId, name: machineId };
      run({
        machine,
        request: { kind: 'docker', target: containerId, action },
        requiresPassword: false,
        successMessage: `${action} on ${row?.name || containerId}`,
        optimisticPatch: () => setStatus(key, optimisticStatus),
        rollback: () => clearStatus(key),
      });
    }
    clearSelection();
  };

  return (
    <div className="bg-bg-secondary border border-border rounded-card overflow-hidden relative">
      {selected.size > 0 && (
        <div className="sticky top-0 z-20 px-4 py-2 bg-ink text-card flex items-center gap-3 text-[12px]">
          <span className="font-mono font-semibold">{selected.size} selected</span>
          <button onClick={() => runBulk('start')} className="px-2 py-1 rounded bg-card/10 hover:bg-card/20">▶ Start</button>
          <button onClick={() => runBulk('restart')} className="px-2 py-1 rounded bg-card/10 hover:bg-card/20">↻ Restart</button>
          <button onClick={() => runBulk('stop')} className="px-2 py-1 rounded bg-card/10 hover:bg-card/20">⏹ Stop</button>
          <button onClick={clearSelection} className="ml-auto text-card/60 hover:text-card">Clear</button>
        </div>
      )}
      <div className="max-h-[calc(100vh-330px)] overflow-auto">
        <table className="w-full text-sm">
          <thead className="sticky top-0 bg-bg-secondary z-10">
            <tr className="border-b border-border text-ink-label text-left text-xs">
              <th className="px-3 py-2.5 font-medium w-8">
                <input
                  type="checkbox"
                  checked={allSelected}
                  onChange={toggleSelectAll}
                  className="accent-ink cursor-pointer"
                  title="Select all"
                />
              </th>
              <th className="px-3 py-2.5 font-medium">Name</th>
              <th className="px-3 py-2.5 font-medium">Image</th>
              <th className="px-3 py-2.5 font-medium">Status</th>
              <th className="px-3 py-2.5 font-medium">Ports</th>
              <th className="px-3 py-2.5 font-medium">Machine</th>
              <th className="px-4 py-2.5 font-medium w-44">Actions</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-ink-hint">
                  {Object.values(data).every(v => v === null) ? 'Loading...' : 'No containers'}
                </td>
              </tr>
            ) : rows.map((c) => {
              const offline = machines.find(m => m.id === c.machineId)?.status === 'offline';
              const machine = { id: c.machineId, name: c.machineName };
              const key = `${c.machineId}:${c.id}`;
              const isSelected = selected.has(key);
              return (
                <tr key={`${c.machineId}-${c.id}`} className={clsx('border-b border-border/20', offline && 'opacity-40', isSelected && 'bg-card-active')}>
                  <td className="px-3 py-2">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => toggleSelect(key)}
                      disabled={offline}
                      className="accent-ink cursor-pointer"
                    />
                  </td>
                  <td className="px-3 py-2 font-mono text-xs">{c.name}</td>
                  <td className="px-3 py-2 text-xs text-ink-label truncate max-w-xs">{c.image}</td>
                  <td className="px-3 py-2">
                    <span className="text-xs">
                      <StatusBadge status={c.status === 'running' ? 'running' : c.status === 'exited' ? 'stopped' : 'available'} />
                      <span className="ml-2 text-ink-hint">{c.statusText}</span>
                    </span>
                  </td>
                  <td className="px-3 py-2 text-xs text-ink-label truncate max-w-xs" title={c.ports.join(', ')}>
                    {c.ports.join(', ') || '—'}
                  </td>
                  <td className="px-3 py-2 text-xs">{c.machineName}</td>
                  <td className="px-4 py-2">
                    <div className="flex gap-1 items-center">
                      <MiniButton label="▶" title="Start" disabled={offline || c.status === 'running'} running={runningKey === `${c.machineId}:docker:${c.id}:start`}
                        onClick={() => {
                          const key = `${c.machineId}:${c.id}`;
                          run({
                            machine,
                            request: { kind: 'docker', target: c.id, action: 'start' },
                            requiresPassword: false,
                            successMessage: `Started ${c.name}`,
                            optimisticPatch: () => setStatus(key, 'running'),
                            rollback: () => clearStatus(key),
                          });
                        }} />
                      <MiniButton label="↻" title="Restart" disabled={offline} running={runningKey === `${c.machineId}:docker:${c.id}:restart`}
                        onClick={() => {
                          const key = `${c.machineId}:${c.id}`;
                          run({
                            machine,
                            request: { kind: 'docker', target: c.id, action: 'restart' },
                            requiresPassword: false,
                            successMessage: `Restarted ${c.name}`,
                            optimisticPatch: () => setStatus(key, 'running'),
                            rollback: () => clearStatus(key),
                          });
                        }} />
                      <MiniButton label="⏹" title="Stop" disabled={offline || c.status !== 'running'} running={runningKey === `${c.machineId}:docker:${c.id}:stop`}
                        onClick={() => {
                          const key = `${c.machineId}:${c.id}`;
                          run({
                            machine,
                            request: { kind: 'docker', target: c.id, action: 'stop' },
                            requiresPassword: false,
                            successMessage: `Stopped ${c.name}`,
                            optimisticPatch: () => setStatus(key, 'exited'),
                            rollback: () => clearStatus(key),
                          });
                        }} />
                      {onOpenLogs && (
                        <>
                          <span className="w-px h-4 bg-border/60 mx-0.5" />
                          <MiniButton label="≡" title="Logs" disabled={offline}
                            onClick={() => onOpenLogs({ type: 'docker', machineId: c.machineId, machineName: c.machineName, targetId: c.id, targetName: c.name })} />
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// Read-only: image actions (remove, pull) are not offered.
function ImagesTable({
  machines, data, search, selectedMachine,
}: {
  machines: MachineStatus[];
  data: Record<string, DockerListResult<DockerImage> | null>;
  search: string;
  selectedMachine: string;
}) {
  const rows = useMemo(() => {
    const all: (DockerImage & { machineName: string })[] = [];
    for (const m of machines) {
      if (selectedMachine !== 'all' && m.id !== selectedMachine) continue;
      const r = data[m.id];
      if (!r || !r.available) continue;
      for (const img of r.items) {
        all.push({ ...img, machineName: m.name });
      }
    }
    const q = search.toLowerCase();
    return q ? all.filter(r => r.repository.toLowerCase().includes(q) || r.tag.toLowerCase().includes(q)) : all;
  }, [machines, data, search, selectedMachine]);

  return (
    <div className="bg-bg-secondary border border-border rounded-card overflow-hidden">
      <div className="max-h-[calc(100vh-330px)] overflow-auto">
        <table className="w-full text-sm">
          <thead className="sticky top-0 bg-bg-secondary z-10">
            <tr className="border-b border-border text-ink-label text-left text-xs">
              <th className="px-4 py-2.5 font-medium">Repository</th>
              <th className="px-3 py-2.5 font-medium">Tag</th>
              <th className="px-3 py-2.5 font-medium">Size</th>
              <th className="px-3 py-2.5 font-medium">Created</th>
              <th className="px-3 py-2.5 font-medium">Machine</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-ink-hint">
                  {Object.values(data).every(v => v === null) ? 'Loading...' : 'No images'}
                </td>
              </tr>
            ) : rows.map((img) => {
              const offline = machines.find(m => m.id === img.machineId)?.status === 'offline';
              return (
                <tr key={`${img.machineId}-${img.id}`} className={clsx('border-b border-border/20', offline && 'opacity-40')}>
                  <td className="px-4 py-2 font-mono text-xs">{img.repository}</td>
                  <td className="px-3 py-2 text-xs text-ink-label">{img.tag}</td>
                  <td className="px-3 py-2 text-xs">{formatBytes(img.size)}</td>
                  <td className="px-3 py-2 text-xs text-ink-label">{img.createdAt}</td>
                  <td className="px-3 py-2 text-xs">{img.machineName}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function MiniButton({
  label, title, onClick, disabled, running, destructive,
}: {
  label: string;
  title: string;
  onClick: () => void;
  disabled?: boolean;
  running?: boolean;
  destructive?: boolean;
}) {
  return (
    <button
      title={title}
      onClick={onClick}
      disabled={disabled || running}
      className={clsx(
        'w-7 h-7 rounded-btn flex items-center justify-center text-xs transition-all border',
        destructive
          ? 'bg-card border-border/60 text-ink-label hover:bg-status-err-bg hover:text-status-err hover:border-status-err/40'
          : 'bg-card border-border/60 text-ink-label hover:bg-card-active hover:text-ink hover:border-border',
        (disabled || running) && 'opacity-30 cursor-not-allowed hover:bg-card hover:border-border/60',
      )}
    >
      {running ? <span className="font-mono">⋯</span> : label}
    </button>
  );
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return '—';
  const k = 1024;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(1)} ${units[i]}`;
}
