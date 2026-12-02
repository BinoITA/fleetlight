'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import clsx from 'clsx';
import type { LiteLLMDeployment, LiteLLMGateway, LiteLLMGatewayStatus, MachineStatus, Site } from '@fleetlight/shared';
import { usePolling } from '@/lib/hooks';
import { useToast } from '@/components/Toast';
import { copyToClipboard } from '@/lib/copyToClipboard';
import { compareMachines, sortMachines } from '@/lib/machineOrder';
import SiteChip from '@/components/SiteChip';

interface Snapshot { gateways: LiteLLMGateway[]; statuses: Record<number, LiteLLMGatewayStatus> }
interface Discovered { machineId: string; machineName: string; container: string; image: string; port: number; baseUrl: string; site: Site }

const fetchSnapshot = () => fetch('/api/litellm').then(r => r.json() as Promise<Snapshot>);
// By name, then id (lib/machineOrder.ts).
const fetchMachines = () => fetch('/api/machines').then(r => (r.ok ? r.json() : []) as Promise<MachineStatus[]>).then(sortMachines);
// Discovery fans out per machine, so results arrive in completion order; show
// them in the machine order instead, by port on the same host.
const byMachineThenPort = (a: Discovered, b: Discovered) =>
  compareMachines({ id: a.machineId, name: a.machineName }, { id: b.machineId, name: b.machineName }) || a.port - b.port;

export default function LiteLLMPage() {
  const { data, refresh } = usePolling(fetchSnapshot, 15_000);
  const { data: machines } = usePolling(fetchMachines, 30_000);
  const [discovered, setDiscovered] = useState<Discovered[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [prefill, setPrefill] = useState<Partial<Discovered> | null>(null);
  const toast = useToast();

  const gateways = useMemo(() => data?.gateways ?? [], [data]);
  const statuses = data?.statuses ?? {};
  const current = gateways.find(g => g.id === selected) ?? gateways[0];
  const currentStatus = current ? statuses[current.id] : undefined;

  const discover = useCallback(async () => {
    try {
      const r = await fetch('/api/litellm/discover');
      if (r.ok) setDiscovered(((await r.json()) as Discovered[]).sort(byMachineThenPort));
    } catch { /* discovery is best-effort */ }
  }, []);
  useEffect(() => { discover(); }, [discover, gateways.length]);

  const refreshGateway = async (id: number) => {
    const r = await fetch(`/api/litellm/${id}/refresh`, { method: 'POST' });
    if (r.ok) { toast.success('Probed'); refresh(); } else toast.error('Probe failed');
  };
  const remove = async (g: LiteLLMGateway) => {
    if (!window.confirm(`Remove gateway "${g.name}" from the dashboard? (LiteLLM itself is untouched)`)) return;
    const r = await fetch(`/api/litellm/${g.id}`, { method: 'DELETE' });
    if (r.ok) { toast.success('Removed'); if (selected === g.id) setSelected(null); refresh(); } else toast.error('Remove failed');
  };
  const setKey = async (g: LiteLLMGateway) => {
    const key = window.prompt(`API key for ${g.name} (master key or an admin virtual key — needed for /model/info and /health). Leave empty to clear.`, '');
    if (key === null) return;
    const r = await fetch(`/api/litellm/${g.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ apiKey: key }) });
    if (r.ok) { toast.success(key ? 'Key saved' : 'Key cleared'); refresh(); } else toast.error('Update failed');
  };

  return (
    <div className="max-w-[1400px]">
      <div className="flex items-baseline justify-between mb-5">
        <div>
          <h1 className="text-page-title text-ink">LiteLLM</h1>
          <p className="text-ink-label text-sm mt-1">The fleet&apos;s gateways — one URL per site, every alias mapped to the fleet host that serves it.</p>
        </div>
        <div className="flex items-center gap-2">
          <button className="fl-btn fl-btn-secondary text-xs" onClick={() => gateways.forEach(g => refreshGateway(g.id))} disabled={gateways.length === 0}>Probe all</button>
          <button className="fl-btn fl-btn-primary text-xs" onClick={() => { setPrefill(null); setFormOpen(v => !v); }}>{formOpen ? 'Close' : '+ Add gateway'}</button>
        </div>
      </div>

      {discovered.length > 0 && (
        <div className="fl-card fl-accent-left-warn mb-4 text-[12px] flex flex-wrap items-center gap-3">
          <span className="text-status-warn font-semibold">LiteLLM found, not registered:</span>
          {discovered.map(d => (
            <button
              key={`${d.machineId}:${d.port}`}
              className="fl-chip"
              title={`${d.container} (${d.image})`}
              onClick={() => { setPrefill(d); setFormOpen(true); }}
            >
              {d.machineName} · :{d.port} → add
            </button>
          ))}
        </div>
      )}

      {formOpen && (
        <AddGatewayForm
          machines={machines ?? []}
          prefill={prefill}
          onDone={(id) => { setFormOpen(false); setPrefill(null); setSelected(id); refresh(); discover(); }}
        />
      )}

      {gateways.length === 0 ? (
        <div className="fl-card text-[13px] text-ink-label">
          No LiteLLM gateway registered yet. Add each gateway by its base URL (for example <span className="inline-code">http://&lt;host&gt;:4000</span>)
          with a key that can read <span className="inline-code">/model/info</span> and <span className="inline-code">/health</span>.
        </div>
      ) : (
        <>
          <div className={clsx('grid gap-3 mb-5', gateways.length >= 3 ? 'grid-cols-3' : 'grid-cols-2')}>
            {gateways.map(g => (
              <GatewayCard
                key={g.id}
                gateway={g}
                status={statuses[g.id]}
                active={current?.id === g.id}
                onSelect={() => setSelected(g.id)}
                onRefresh={() => refreshGateway(g.id)}
                onSetKey={() => setKey(g)}
                onRemove={() => remove(g)}
              />
            ))}
          </div>
          {current && <DeploymentTable gateway={current} status={currentStatus} />}
        </>
      )}
    </div>
  );
}

function GatewayCard({ gateway: g, status: s, active, onSelect, onRefresh, onSetKey, onRemove }: {
  gateway: LiteLLMGateway; status?: LiteLLMGatewayStatus; active: boolean;
  onSelect: () => void; onRefresh: () => void; onSetKey: () => void; onRemove: () => void;
}) {
  const toast = useToast();
  const unexpected = s ? s.unhealthyCount - s.unhealthyExpectedCount : 0;
  const level: 'ok' | 'warn' | 'err' | 'none' = !s ? 'none' : !s.reachable ? 'err' : (!s.ready || !s.keyOk || unexpected > 0) ? 'warn' : 'ok';
  const accent = level === 'err' ? 'fl-accent-left-err' : level === 'warn' ? 'fl-accent-left-warn' : level === 'ok' ? 'fl-accent-left-ok' : '';
  const copy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (await copyToClipboard(`${g.baseUrl}/v1`)) toast.success('base_url copied'); else toast.error('Clipboard blocked');
  };
  return (
    <div onClick={onSelect} className={clsx('fl-card cursor-pointer transition-colors', accent, active ? 'bg-card-alt' : 'hover:bg-card-alt')}>
      <div className="flex items-start justify-between gap-2 mb-2">
        <div className="min-w-0">
          <div className="text-section-title text-ink truncate">{g.name}</div>
          <button onClick={copy} className="font-mono text-body-sm text-ink-hint hover:text-ink tabular-nums" title="Copy base_url (…/v1)">{g.baseUrl}/v1</button>
        </div>
        <SiteChip site={g.site} />
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] font-mono">
        <Kv label="up" ok={s?.reachable} text={!s ? '…' : s.reachable ? 'yes' : 'no'} />
        <Kv label="ready" ok={s?.ready} text={!s ? '…' : s.ready ? (s.db ? `db ${s.db}` : 'yes') : 'no'} />
        <Kv label="key" ok={s?.keyOk} text={!s ? '…' : !g.hasKey ? 'missing' : s.keyOk ? 'ok' : 'rejected'} />
        {s?.version && <Kv label="v" text={s.version} />}
      </div>
      <div className="mt-3 pt-3 border-t border-border-light flex items-center justify-between">
        <div className="text-[11px] text-ink-label tabular-nums">
          {s?.keyOk ? (
            <>
              <span className="font-semibold text-ink">{s.aliasCount}</span> aliases · <span className="font-semibold text-ink">{s.deployments.length}</span> deployments ·{' '}
              <span className={clsx(s.healthyCount > 0 && 'text-status-ok')}>{s.healthyCount} healthy</span>
              {unexpected > 0 && <span className="text-status-err"> · {unexpected} unhealthy</span>}
              {s.unhealthyExpectedCount > 0 && <span className="text-ink-hint" title="Targets a machine whose agent is offline — the machine-offline alert covers it"> · {s.unhealthyExpectedCount} on offline host</span>}
              {!s.healthChecked && <span className="text-status-warn"> · health n/a</span>}
            </>
          ) : (
            <span className={clsx(level === 'err' ? 'text-status-err' : 'text-status-warn')}>{s?.error ?? 'not probed yet'}</span>
          )}
        </div>
        <div className="flex gap-1" onClick={e => e.stopPropagation()}>
          <button className="fl-btn fl-btn-secondary text-[10px] px-2 py-0.5" onClick={onRefresh} title="Probe now">↻</button>
          <button className="fl-btn fl-btn-secondary text-[10px] px-2 py-0.5" onClick={onSetKey} title="Set / clear API key">key</button>
          <button className="fl-btn fl-btn-danger text-[10px] px-2 py-0.5" onClick={onRemove} title="Remove from dashboard">✕</button>
        </div>
      </div>
      {s?.checkedAt && <div className="text-[10px] text-ink-hint mt-2">checked {new Date(s.checkedAt).toLocaleTimeString()}</div>}
    </div>
  );
}

function Kv({ label, ok, text }: { label: string; ok?: boolean; text: string }) {
  return (
    <span className="inline-flex items-center gap-1">
      <span className={clsx('fl-dot', ok === undefined ? 'fl-dot-ok' : ok ? 'fl-dot-service' : 'fl-dot-err')} />
      <span className="text-ink-hint">{label}</span>
      <span className={clsx(ok === false ? 'text-status-err' : 'text-ink')}>{text}</span>
    </span>
  );
}

function DeploymentTable({ gateway, status }: { gateway: LiteLLMGateway; status?: LiteLLMGatewayStatus }) {
  const [filter, setFilter] = useState('');
  const rows = useMemo(() => {
    const all = status?.deployments ?? [];
    const q = filter.trim().toLowerCase();
    return q ? all.filter(d => d.alias.toLowerCase().includes(q) || d.model.toLowerCase().includes(q) || (d.machineName ?? '').toLowerCase().includes(q)) : all;
  }, [status, filter]);

  if (!status?.keyOk) {
    return (
      <div className="fl-card text-[13px] text-ink-label">
        {status?.error ?? 'Waiting for the first probe…'}{' '}
        {!gateway.hasKey && <span>— use <span className="font-semibold">key</span> on the card to store one.</span>}
      </div>
    );
  }

  return (
    <div className="fl-card p-0 overflow-hidden">
      <div className="flex items-center justify-between px-4 py-2.5 border-b border-border">
        <span className="fl-label">{gateway.name} · {status.aliasCount} aliases / {rows.length} deployments</span>
        <input className="fl-input text-xs font-mono w-56" placeholder="filter alias / model / host" value={filter} onChange={e => setFilter(e.target.value)} />
      </div>
      <div className="overflow-x-auto">
        <table className="fl-table">
          <thead>
            <tr><th>Alias</th><th>#</th><th>Serves via</th><th>Model</th><th>Instance</th><th>LiteLLM health</th></tr>
          </thead>
          <tbody>
            {rows.map((d, i) => {
              const first = i === 0 || rows[i - 1].alias !== d.alias;
              return (
                <tr key={`${d.alias}|${d.apiBase}|${d.model}|${i}`} className={clsx(d.health === 'unhealthy' && 'fl-row-err')}>
                  <td className={clsx('font-mono text-body-sm', !first && 'text-ink-hint')}>{first ? d.alias : '↳'}</td>
                  <td className="font-mono tabular-nums text-ink-hint">{d.order ?? '—'}</td>
                  <td className="text-body-sm"><Target d={d} /></td>
                  <td className="font-mono text-[11px] text-ink-label max-w-[320px] truncate" title={d.model}>{d.model.replace(/^openai\//, '')}</td>
                  <td className="text-[11px]"><InstanceCell d={d} /></td>
                  <td className="text-[11px]"><HealthCell d={d} /></td>
                </tr>
              );
            })}
            {rows.length === 0 && <tr><td colSpan={6} className="text-center py-6 text-ink-hint">No deployments match.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Target({ d }: { d: LiteLLMDeployment }) {
  if (d.viaGatewayName) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <span className="fl-badge bg-status-info-bg text-status-info">→ {d.viaGatewayName}</span>
        <span className="font-mono text-[10px] text-ink-hint">{d.targetHost}:{d.targetPort}</span>
      </span>
    );
  }
  if (d.machineId) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <Link href={`/machines/${d.machineId}`} className="text-ink font-medium hover:underline">{d.machineName}</Link>
        <span className="font-mono text-[10px] text-ink-hint tabular-nums">:{d.targetPort}</span>
      </span>
    );
  }
  return <span className="font-mono text-[11px] text-ink-hint" title={d.apiBase}>{d.targetHost ? `${d.targetHost}:${d.targetPort}` : (d.apiBase ?? 'provider default')}</span>;
}

function InstanceCell({ d }: { d: LiteLLMDeployment }) {
  if (d.viaGatewayName) return <span className="text-ink-hint">via gateway</span>;
  if (d.instanceLive === undefined) return <span className="text-ink-hint">—</span>;
  if (!d.instanceLive) return <span className="text-status-err" title="No inference server detected on that machine:port right now">not detected</span>;
  return (
    <span className="inline-flex items-center gap-1.5" title={(d.instanceModels ?? []).join(', ')}>
      <span className="fl-dot fl-dot-service" />
      <span className="text-ink">{d.instanceBackend}</span>
      {d.instanceModels && d.instanceModels.length > 0 && (() => {
        // Multi-model backends (ollama): show the model this deployment routes
        // to when it's among the instance's models, else the first one.
        const want = d.model.replace(/^[a-z_]+\//, '').toLowerCase();
        const hit = d.instanceModels.find(m => m.toLowerCase() === want || want.endsWith('/' + m.toLowerCase()) || m.toLowerCase().endsWith('/' + want));
        const shown = hit ?? d.instanceModels[0];
        return <span className={clsx('font-mono truncate max-w-[180px]', hit ? 'text-ink' : 'text-ink-hint')}>{shown}{d.instanceModels.length > 1 ? ` +${d.instanceModels.length - 1}` : ''}</span>;
      })()}
    </span>
  );
}

function HealthCell({ d }: { d: LiteLLMDeployment }) {
  if (d.health === 'healthy') return <span className="inline-flex items-center gap-1.5"><span className="fl-dot fl-dot-service" />healthy</span>;
  if (d.health === 'unhealthy') return <span className="inline-flex items-center gap-1.5 text-status-err" title={d.healthError}><span className="fl-dot fl-dot-err" />unhealthy</span>;
  return <span className="text-ink-hint" title="LiteLLM's /health did not probe this deployment (health checks are off for it)">not probed</span>;
}

function AddGatewayForm({ machines, prefill, onDone }: { machines: MachineStatus[]; prefill: Partial<Discovered> | null; onDone: (id: number) => void }) {
  const toast = useToast();
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState(prefill?.baseUrl ?? '');
  const [apiKey, setApiKey] = useState('');
  const [site, setSite] = useState<Site>(prefill?.site ?? '');
  const [machineId, setMachineId] = useState(prefill?.machineId ?? '');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (prefill) { setBaseUrl(prefill.baseUrl ?? ''); setSite(prefill.site ?? ''); setMachineId(prefill.machineId ?? ''); }
  }, [prefill]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await fetch('/api/litellm', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        // An empty site falls back to the machine's own tag on the server.
        body: JSON.stringify({ name: name || undefined, baseUrl, apiKey, site: site.trim() || undefined, machineId: machineId || undefined }),
      });
      const j = await r.json();
      if (!r.ok || !j.ok) { toast.error(j.error || 'Add failed'); return; }
      toast.success(`Registered ${j.gateway?.name ?? baseUrl}`);
      onDone(j.gateway.id);
    } catch { toast.error('Add failed'); } finally { setBusy(false); }
  };

  return (
    <form onSubmit={submit} className="fl-card mb-5 grid grid-cols-2 gap-3 text-[12px]">
      <label className="flex flex-col gap-1"><span className="fl-label">Base URL</span>
        <input className="fl-input text-xs font-mono" required placeholder="http://litellm.local:4000" value={baseUrl} onChange={e => setBaseUrl(e.target.value)} /></label>
      <label className="flex flex-col gap-1"><span className="fl-label">API key (master or admin virtual key)</span>
        <input className="fl-input text-xs font-mono" type="password" autoComplete="off" placeholder="sk-…" value={apiKey} onChange={e => setApiKey(e.target.value)} /></label>
      <label className="flex flex-col gap-1"><span className="fl-label">Name (optional)</span>
        <input className="fl-input text-xs" placeholder="Main LiteLLM" value={name} onChange={e => setName(e.target.value)} /></label>
      <div className="grid grid-cols-2 gap-3">
        <label className="flex flex-col gap-1"><span className="fl-label">Site (optional)</span>
          <input className="fl-input text-xs" maxLength={32} placeholder="e.g. lab, cloud" value={site} onChange={e => setSite(e.target.value)} /></label>
        <label className="flex flex-col gap-1"><span className="fl-label">Runs on</span>
          <select className="fl-input text-xs" value={machineId} onChange={e => setMachineId(e.target.value)}>
            <option value="">auto (match URL host)</option>
            {machines.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select></label>
      </div>
      <div className="col-span-2 flex items-center justify-between">
        <span className="text-ink-hint">The key is stored in the dashboard DB and only used server-side for <span className="font-mono">/model/info</span> and <span className="font-mono">/health</span>.</span>
        <button className="fl-btn fl-btn-primary text-xs" disabled={busy}>{busy ? 'Probing…' : 'Register'}</button>
      </div>
    </form>
  );
}
