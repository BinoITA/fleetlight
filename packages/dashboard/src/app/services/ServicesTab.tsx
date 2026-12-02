'use client';

import { useMemo, useState } from 'react';
import clsx from 'clsx';
import type { Service, MachineStatus } from '@fleetlight/shared';
import type { LogTarget } from '@/components/LogPanel';
import StatusBadge from '@/components/StatusBadge';
import { useActionRunner } from './useActionRunner';

// ===== Service classification =====

// Prefixes that indicate a system/OS service (hidden by default)
const SYSTEM_PREFIXES_MAC = [
  'com.apple.', 'com.openssh.', 'com.google.', 'com.microsoft.',
  'com.adobe.', 'system.', 'loginwindow', 'com.crowdstrike.',
  'com.jamf.', 'com.bombich.', 'com.paragon-software.',
];

const SYSTEM_PREFIXES_LINUX = [
  'systemd-', 'dbus', 'accounts-daemon', 'polkit', 'udisks',
  'upower', 'avahi-', 'bluetooth', 'ModemManager', 'NetworkManager',
  'cups', 'gdm', 'lightdm', 'snap.', 'packagekit', 'thermald',
  'irqbalance', 'kerneloops', 'rsyslog', 'cron', 'atd.',
  'unattended-upgrades', 'whoopsie', 'apport', 'fwupd',
  'switcheroo-control', 'power-profiles-daemon',
];

// Services we care about — AI infra, dev tools, user-deployed
const AI_INFRA_PATTERNS = [
  /ollama/i, /docker/i, /vllm/i, /llama/i, /lmstudio/i,
  /nvidia/i, /cuda/i, /gpu/i, /triton/i, /tensorrt/i, /nemo/i,
  /huggingface/i, /transformers/i, /pytorch/i, /tensorflow/i,
  /jupyter/i, /mlflow/i, /ray/i, /celery/i,
];

const DEV_TOOL_PATTERNS = [
  /nginx/i, /apache/i, /postgres/i, /mysql/i, /redis/i,
  /mongo/i, /node/i, /python/i, /flask/i, /fastapi/i,
  /uvicorn/i, /gunicorn/i, /pm2/i, /supervisor/i,
  /ssh/i, /tailscale/i, /wireguard/i, /zerotier/i,
  /prometheus/i, /grafana/i, /caddy/i, /traefik/i,
  /minio/i, /qdrant/i, /weaviate/i, /chromadb/i,
  /fleetlight/i,
];

type ServiceCategory = 'ai' | 'dev' | 'system' | 'other';

function categorizeService(name: string, os: 'linux' | 'darwin'): ServiceCategory {
  const lower = name.toLowerCase();

  if (AI_INFRA_PATTERNS.some(p => p.test(lower))) return 'ai';
  if (DEV_TOOL_PATTERNS.some(p => p.test(lower))) return 'dev';

  if (os === 'darwin') {
    if (SYSTEM_PREFIXES_MAC.some(prefix => lower.startsWith(prefix))) return 'system';
  } else {
    if (SYSTEM_PREFIXES_LINUX.some(prefix => lower.startsWith(prefix))) return 'system';
  }

  // On macOS, anything starting with com.apple is system (catch-all)
  if (os === 'darwin' && lower.startsWith('com.apple.')) return 'system';

  return 'other';
}

const CATEGORY_BADGE: Record<ServiceCategory, { label: string; className: string } | null> = {
  ai: { label: 'AI', className: 'bg-card-active text-ink' },
  dev: { label: 'DEV', className: 'bg-status-info/15 text-status-info' },
  system: null,
  other: null,
};

// ===== Component =====

interface Props {
  machines: MachineStatus[];
  data: Record<string, Service[] | null>;
  search: string;
  selectedMachine: string;
  refetch: () => void;
  onOpenLogs?: (target: LogTarget) => void;
}

export default function ServicesTab({ machines, data, search, selectedMachine, refetch, onOpenLogs }: Props) {
  const { run, runningKey } = useActionRunner(refetch);
  const [showSystem, setShowSystem] = useState(false);
  // Optimistic status overrides keyed by `${machineId}:${name}` while an action is in flight.
  const [statusOverrides, setStatusOverrides] = useState<Record<string, Service['status']>>({});
  const setStatus = (key: string, status: Service['status']) =>
    setStatusOverrides(s => ({ ...s, [key]: status }));
  const clearStatus = (key: string) =>
    setStatusOverrides(s => { const next = { ...s }; delete next[key]; return next; });

  const rows = useMemo(() => {
    const all: (Service & { machineName: string; machineOs: 'linux' | 'darwin'; category: ServiceCategory })[] = [];
    for (const m of machines) {
      if (selectedMachine !== 'all' && m.id !== selectedMachine) continue;
      const services = data[m.id];
      if (!services) continue;
      const os = inferOs(m);
      for (const s of services) {
        const category = categorizeService(s.name, os);
        const overriddenStatus = statusOverrides[`${m.id}:${s.name}`] ?? s.status;
        all.push({ ...s, status: overriddenStatus, machineId: m.id, machineName: m.name, machineOs: os, category });
      }
    }

    // Filter system services unless toggled
    let filtered = showSystem ? all : all.filter(s => s.category !== 'system');

    // Search filter
    const q = search.toLowerCase();
    if (q) {
      filtered = filtered.filter(s =>
        s.name.toLowerCase().includes(q) ||
        s.description?.toLowerCase().includes(q) ||
        s.category.includes(q)
      );
    }

    // Sort: AI first, then dev, then other, then system. Active before inactive.
    const categoryOrder: Record<ServiceCategory, number> = { ai: 0, dev: 1, other: 2, system: 3 };
    const statusOrder: Record<string, number> = { active: 0, failed: 1, loaded: 2, inactive: 3, unknown: 4 };
    filtered.sort((a, b) => {
      const catDiff = categoryOrder[a.category] - categoryOrder[b.category];
      if (catDiff !== 0) return catDiff;
      return (statusOrder[a.status] ?? 4) - (statusOrder[b.status] ?? 4);
    });

    return filtered;
  }, [machines, data, search, selectedMachine, showSystem, statusOverrides]);

  const totalCount = useMemo(() => {
    let count = 0;
    for (const m of machines) {
      if (selectedMachine !== 'all' && m.id !== selectedMachine) continue;
      count += (data[m.id] || []).length;
    }
    return count;
  }, [machines, data, selectedMachine]);

  const hiddenCount = totalCount - rows.length;
  const aiCount = rows.filter(r => r.category === 'ai').length;
  const devCount = rows.filter(r => r.category === 'dev').length;

  return (
    <div>
      {/* Filter bar */}
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-3 text-[11px]">
          <span className="font-mono text-ink-label">
            Showing <span className="text-ink font-semibold">{rows.length}</span> of {totalCount}
          </span>
          {aiCount > 0 && (
            <span className="font-mono">
              <span className="text-ink font-semibold">{aiCount}</span> <span className="text-ink-hint">AI</span>
            </span>
          )}
          {devCount > 0 && (
            <span className="font-mono">
              <span className="text-status-info font-semibold">{devCount}</span> <span className="text-ink-hint">dev</span>
            </span>
          )}
        </div>
        <button
          onClick={() => setShowSystem(!showSystem)}
          className={clsx(
            'text-[10px] font-mono px-2 py-1 rounded transition-colors',
            showSystem
              ? 'bg-card-active text-ink border border-border'
              : 'text-ink-hint hover:text-ink-label',
          )}
        >
          {showSystem ? `Hide ${hiddenCount > 0 ? hiddenCount : ''} system` : `+ ${totalCount - rows.length} system services`}
        </button>
      </div>

      {/* Table */}
      <div className="fl-card p-0 overflow-hidden">
        <div className="max-h-[calc(100vh-320px)] overflow-auto">
          <table className="w-full text-[13px]">
            <thead className="sticky top-0 bg-card-active z-10">
              <tr className="border-b border-border">
                <th className="px-5 py-2.5 text-left fl-label">Name</th>
                <th className="px-3 py-2.5 text-left fl-label w-16">Type</th>
                <th className="px-3 py-2.5 text-left fl-label">Machine</th>
                <th className="px-3 py-2.5 text-left fl-label">Status</th>
                <th className="px-3 py-2.5 text-left fl-label">Description</th>
                <th className="px-4 py-2.5 text-left fl-label w-44">Actions</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-ink-hint">
                    {Object.values(data).every(v => v === null) ? 'Loading...' : 'No services found'}
                  </td>
                </tr>
              ) : rows.map((s, i) => {
                const requiresPw = s.machineOs === 'linux' || s.scope === 'system';
                const machine = { id: s.machineId, name: s.machineName };
                const disabled = machines.find(m => m.id === s.machineId)?.status === 'offline';
                const badge = CATEGORY_BADGE[s.category];

                return (
                  <tr
                    key={`${s.machineId}-${s.name}-${i}`}
                    className={clsx(
                      'table-row border-b border-border/20',
                      disabled && 'opacity-30',
                      s.category === 'ai' && 'bg-card-alt',
                    )}
                  >
                    <td className="px-5 py-2">
                      <span className={clsx(
                        'font-mono text-xs',
                        s.category === 'ai' && 'text-ink font-semibold',
                        s.category === 'dev' && 'text-status-info',
                        s.category === 'system' && 'text-ink-hint',
                      )}>
                        {s.name}
                      </span>
                    </td>
                    <td className="px-3 py-2">
                      {badge && (
                        <span className={clsx('text-[8px] px-1.5 py-0.5 rounded font-bold tracking-wider', badge.className)}>
                          {badge.label}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-ink-label text-xs">{s.machineName}</td>
                    <td className="px-3 py-2">
                      <StatusBadge status={
                        s.status === 'active' ? 'running' :
                        s.status === 'inactive' ? 'stopped' :
                        s.status === 'failed' ? 'offline' :
                        'available'
                      } />
                    </td>
                    <td className="px-3 py-2 text-ink-label text-xs truncate max-w-md">{s.description || '—'}</td>
                    <td className="px-4 py-2">
                      <div className="flex gap-1 items-center">
                        <ActionButton label="▶" title="Start" disabled={disabled || s.status === 'active'} running={runningKey === `${s.machineId}:service:${s.name}:start`}
                          onClick={() => {
                            const key = `${s.machineId}:${s.name}`;
                            run({
                              machine,
                              request: { kind: 'service', target: s.name, action: 'start', scope: s.scope },
                              requiresPassword: requiresPw,
                              successMessage: `Started ${s.name}`,
                              optimisticPatch: () => setStatus(key, 'active'),
                              rollback: () => clearStatus(key),
                            });
                          }} />
                        <ActionButton label="↻" title="Restart" disabled={disabled} running={runningKey === `${s.machineId}:service:${s.name}:restart`}
                          onClick={() => {
                            const key = `${s.machineId}:${s.name}`;
                            run({
                              machine,
                              request: { kind: 'service', target: s.name, action: 'restart', scope: s.scope },
                              requiresPassword: requiresPw,
                              successMessage: `Restarted ${s.name}`,
                              optimisticPatch: () => setStatus(key, 'active'),
                              rollback: () => clearStatus(key),
                            });
                          }} />
                        <ActionButton label="⏹" title="Stop" disabled={disabled || s.status !== 'active'} running={runningKey === `${s.machineId}:service:${s.name}:stop`}
                          destructive={isCritical(s.name)}
                          onClick={() => {
                            const key = `${s.machineId}:${s.name}`;
                            run({
                              machine,
                              request: { kind: 'service', target: s.name, action: 'stop', scope: s.scope },
                              requiresPassword: requiresPw,
                              destructive: isCritical(s.name),
                              confirmationLabel: `Stop ${s.name} on ${s.machineName}?`,
                              successMessage: `Stopped ${s.name}`,
                              optimisticPatch: () => setStatus(key, 'inactive'),
                              rollback: () => clearStatus(key),
                            });
                          }} />
                        {onOpenLogs && (
                          <>
                            <span className="w-px h-4 bg-border/60 mx-0.5" />
                            <ActionButton label="≡" title="Logs" disabled={disabled}
                              onClick={() => onOpenLogs({ type: 'service', machineId: s.machineId, machineName: s.machineName, targetId: s.name, targetName: s.name })} />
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
    </div>
  );
}

function ActionButton({ label, title, onClick, disabled, running, destructive }: {
  label: string; title: string; onClick: () => void; disabled?: boolean; running?: boolean; destructive?: boolean;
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

function inferOs(m: MachineStatus): 'linux' | 'darwin' {
  const os = m.specs?.os || '';
  if (/mac|darwin|os x/i.test(os)) return 'darwin';
  return 'linux';
}

function isCritical(serviceName: string): boolean {
  const critical = ['docker.service', 'ssh.service', 'sshd', 'systemd', 'com.apple.WindowServer', 'com.apple.loginwindow'];
  return critical.some(c => serviceName.includes(c));
}
