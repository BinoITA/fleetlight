'use client';

import { Command } from 'cmdk';
import { useEffect, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import clsx from 'clsx';
import { useToast } from './Toast';
import { copyModelApi } from '@/lib/modelApi';
import { sortMachines } from '@/lib/machineOrder';
import { machineAddress } from '@/lib/machineAddress';
import type { MachineStatus, ModelWithMachine } from '@fleetlight/shared';

interface DockerCtxItem {
  machineId: string;
  machineName: string;
  id: string;
  name: string;
  status: string;
}

// Global ⌘K launcher: jump-to-page + dynamic items (running models, recent
// containers). Loads its data lazily when the palette opens to keep cold-load cheap.
export default function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [machines, setMachines] = useState<MachineStatus[]>([]);
  const [models, setModels] = useState<ModelWithMachine[]>([]);
  const [containers, setContainers] = useState<DockerCtxItem[]>([]);
  const router = useRouter();
  const toast = useToast();

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const isMac = navigator.platform.toLowerCase().includes('mac');
      const trigger = isMac ? e.metaKey : e.ctrlKey;
      if (trigger && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen(o => !o);
      }
      if (e.key === 'Escape') setOpen(false);
    }
    // Programmatic open — the sidebar search button dispatches this event so
    // ⌘K is discoverable by click, not just by knowing the shortcut.
    function onOpenEvent() { setOpen(true); }
    window.addEventListener('keydown', onKey);
    window.addEventListener('commandPalette:open', onOpenEvent as EventListener);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('commandPalette:open', onOpenEvent as EventListener);
    };
  }, []);

  // Lazy-load command data when the palette opens.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    (async () => {
      try {
        const [mRes, modRes] = await Promise.all([
          fetch('/api/machines').then(r => r.ok ? r.json() : []),
          fetch('/api/models').then(r => r.ok ? r.json() : []),
        ]);
        if (cancelled) return;
        // The fleet-wide machine order (lib/machineOrder.ts), as in the
        // sidebar; the container items below follow the same order.
        const ms = sortMachines(mRes as MachineStatus[]);
        setMachines(ms);
        setModels(modRes);

        // Fan out container fetches per online machine.
        const online = ms.filter(m => m.status === 'online');
        const containerLists = await Promise.all(online.map(async m => {
          try {
            const r = await fetch(`/api/machines/${m.id}/docker/containers`);
            if (!r.ok) return [];
            const data = await r.json();
            if (!data.available) return [];
            return (data.items as DockerCtxItem[]).map(c => ({
              ...c, machineId: m.id, machineName: m.name,
            }));
          } catch { return []; }
        }));
        if (cancelled) return;
        setContainers(containerLists.flat().slice(0, 12));
      } catch { /* swallow */ }
    })();
    return () => { cancelled = true; };
  }, [open]);

  const close = () => { setOpen(false); setSearch(''); };
  const go = (path: string) => { router.push(path); close(); };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[100] flex items-start justify-center pt-[10vh] bg-black/40" onClick={close}>
      <div onClick={e => e.stopPropagation()} className="w-[640px] max-w-[90vw] rounded-modal border border-border bg-card shadow-2xl overflow-hidden">
        <Command label="Command Menu" shouldFilter>
          <div className="border-b border-border">
            <Command.Input
              autoFocus
              placeholder="Type a command, search a model or container…"
              value={search}
              onValueChange={setSearch}
              className="w-full px-4 py-3 text-sm text-ink bg-transparent outline-none placeholder:text-ink-hint"
            />
          </div>
          <Command.List className="max-h-[60vh] overflow-y-auto p-2">
            <Command.Empty className="px-3 py-6 text-center text-ink-hint text-sm">No matches.</Command.Empty>

            <Command.Group heading="Navigate" className="text-[10px] uppercase tracking-wider text-ink-hint font-semibold px-2 py-1">
              {/* Letter pairs match the collapsed sidebar abbreviations — same identifier
               * regardless of how the user opens the page (sidebar, ⌘K, deep link). */}
              <PItem onSelect={() => go('/')} icon="OV" label="Overview" hint="/ home" />
              <PItem onSelect={() => go('/models')} icon="MD" label="Models" hint="running + on disk" />
              <PItem onSelect={() => go('/machines')} icon="MC" label="Machines" hint="all machines table" />
              <PItem onSelect={() => go('/litellm')} icon="LL" label="LiteLLM" hint="gateways · alias routing · deployment health" />
              <PItem onSelect={() => go('/analytics')} icon="AN" label="Analytics" hint="gateway + hardware" />
              <PItem onSelect={() => go('/services')} icon="SV" label="Services" hint="services / ports / docker" />
              <PItem onSelect={() => go('/events')} icon="AU" label="Audit log" hint="lifecycle trail" />
              <PItem onSelect={() => go('/docs')} icon="DC" label="Docs" hint="quick reference" />
              <PItem onSelect={() => go('/api-docs')} icon="AP" label="API Docs" hint="gateway reference" />
              <PItem onSelect={() => go('/settings')} icon="ST" label="Settings" hint="" />
            </Command.Group>

            {machines.length > 0 && (
              <Command.Group heading="Machines" className="text-[10px] uppercase tracking-wider text-ink-hint font-semibold px-2 py-1 mt-2">
                {machines.map(m => {
                  // The real address, not the loopback a tunnelled agent registers.
                  const { address, note } = machineAddress(m);
                  return (
                    <PItem
                      key={m.id}
                      onSelect={() => go(`/machines/${m.id}`)}
                      icon={<span className={clsx('fl-dot', m.status === 'online' ? 'fl-dot-service' : 'fl-dot-err')} />}
                      label={m.name}
                      hint={`${address ?? note} · ${m.status}`}
                    />
                  );
                })}
              </Command.Group>
            )}

            {models.filter(m => m.status === 'running').length > 0 && (
              <Command.Group heading="Running models — copy API base URL + model" className="text-[10px] uppercase tracking-wider text-ink-hint font-semibold px-2 py-1 mt-2">
                {models.filter(m => m.status === 'running').slice(0, 12).map(m => (
                  <PItem
                    key={`${m.machineId}-${m.name}`}
                    onSelect={async () => { await copyModelApi(m.name, toast); close(); }}
                    icon={<span className="fl-dot fl-dot-service" />}
                    label={`Copy API · ${m.displayName || m.name}`}
                    hint={`${m.machineName} · ${m.backendType}`}
                  />
                ))}
              </Command.Group>
            )}

            {containers.length > 0 && (
              <Command.Group heading="Containers — open logs" className="text-[10px] uppercase tracking-wider text-ink-hint font-semibold px-2 py-1 mt-2">
                {containers.map(c => (
                  <PItem
                    key={`${c.machineId}-${c.id}`}
                    onSelect={() => go(`/services?tab=docker&machine=${c.machineId}`)}
                    icon={<span className={clsx('fl-dot', c.status === 'running' ? 'fl-dot-service' : 'fl-dot-ok')} />}
                    label={c.name}
                    hint={`${c.machineName} · ${c.status}`}
                  />
                ))}
              </Command.Group>
            )}
          </Command.List>
        </Command>
        <div className="border-t border-border px-3 py-1.5 text-[10px] font-mono text-ink-hint flex items-center gap-3">
          <span>↑↓ navigate</span><span>↵ select</span><span>esc close</span>
        </div>
      </div>
    </div>
  );
}

function PItem({ onSelect, icon, label, hint }: { onSelect: () => void; icon: ReactNode; label: string; hint?: string }) {
  return (
    <Command.Item
      onSelect={onSelect}
      className="flex items-center gap-3 px-3 py-2 rounded-btn cursor-pointer text-sm text-ink data-[selected=true]:bg-card-active aria-selected:bg-card-active"
    >
      <span className="font-mono text-[10px] text-ink-hint w-6 flex items-center justify-center tracking-wider">{icon}</span>
      <span className="flex-1 truncate">{label}</span>
      {hint && <span className="text-[10px] font-mono text-ink-hint truncate">{hint}</span>}
    </Command.Item>
  );
}
