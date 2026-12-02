'use client';

import { usePolling } from '@/lib/hooks';
import { sortMachines } from '@/lib/machineOrder';
import { useEffect, useState } from 'react';
import type { MachineStatus } from '@fleetlight/shared';
import StatusBadge from '@/components/StatusBadge';
import { useTheme } from '@/components/ThemeProvider';
import clsx from 'clsx';
import { useToast } from '@/components/Toast';
import { APP_VERSION } from '@/lib/version';
import type { AlertRule, PublicAlertConfig, AlertsSnapshot, AlertKind } from '@/lib/alerts/types';

async function fetchMachines(): Promise<MachineStatus[]> {
  const res = await fetch('/api/machines');
  if (!res.ok) return [];
  // By name, then id (lib/machineOrder.ts).
  return sortMachines(await res.json());
}

export default function SettingsPage() {
  const { data: machines } = usePolling(fetchMachines, 10000);
  const { theme, density, setTheme, setDensity } = useTheme();

  return (
    <div className="max-w-3xl">
      <div className="mb-8 animate-fade-in">
        <h1 className="font-display text-2xl font-bold tracking-tight">Settings</h1>
        <p className="text-ink-label text-sm mt-1">Dashboard and agent configuration</p>
      </div>

      {/* Machines */}
      <section className="mb-8 animate-slide-up">
        <div className="fl-label mb-3">Machines</div>
        <div className="fl-card p-0 overflow-hidden">
          {machines && machines.length > 0 ? (
            <table className="w-full text-[13px]">
              <thead>
                <tr className="border-b border-border">
                  <th className="px-5 py-2.5 text-left fl-label">Name</th>
                  <th className="px-4 py-2.5 text-left fl-label">IP</th>
                  <th className="px-4 py-2.5 text-left fl-label">Port</th>
                  <th className="px-4 py-2.5 text-left fl-label">Status</th>
                  <th className="px-4 py-2.5 text-left fl-label">Specs</th>
                </tr>
              </thead>
              <tbody>
                {machines.map(m => (
                  <tr key={m.id} className="table-row border-b border-border/30">
                    <td className="px-5 py-2.5 font-semibold text-ink">{m.name}</td>
                    <td className="px-4 py-2.5 font-mono text-xs text-ink-label">
                      <div>{m.ip}</div>
                      {m.vpnIp && <div className="text-status-info">vpn · {m.vpnIp}</div>}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-xs text-ink-label">{m.port}</td>
                    <td className="px-4 py-2.5"><StatusBadge status={m.status} /></td>
                    <td className="px-4 py-2.5 text-xs text-ink-hint">
                      {m.specs ? `${m.specs.cpu || ''} · ${m.specs.ram || ''}` : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="px-5 py-8 text-center text-ink-hint text-sm">
              No machines registered
            </div>
          )}
        </div>
      </section>

      {/* Agent env vars reference */}
      <section className="mb-8 animate-slide-up" style={{ animationDelay: '20ms' }}>
        <div className="fl-label mb-3">Agent environment variables</div>
        <div className="fl-card p-5 space-y-3 text-[12px] text-ink-label">
          <p>
            These are set in the agent host&apos;s environment (typically via its launchd plist, systemd unit or a
            wrapper script). They&apos;re documented here rather than configurable because the agent reads them on
            boot — change them in the host&apos;s startup configuration and restart the agent.
          </p>
          <table className="w-full text-[12px]">
            <thead>
              <tr className="border-b border-border">
                <th className="text-left py-2 fl-label">Var</th>
                <th className="text-left py-2 fl-label">Purpose</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-border-light">
                <td className="py-2 pr-3 font-mono text-[11px] text-ink whitespace-nowrap">MACHINE_ID</td>
                <td className="py-2 text-ink-hint">Stable identifier the agent registers with. Unset = standalone mode (no dashboard push).</td>
              </tr>
              <tr className="border-b border-border-light">
                <td className="py-2 pr-3 font-mono text-[11px] text-ink whitespace-nowrap">MACHINE_NAME</td>
                <td className="py-2 text-ink-hint">Human-readable name shown in the dashboard. Defaults to <code className="inline-code">os.hostname()</code>.</td>
              </tr>
              <tr className="border-b border-border-light">
                <td className="py-2 pr-3 font-mono text-[11px] text-ink whitespace-nowrap">DASHBOARD_URL</td>
                <td className="py-2 text-ink-hint">Where the agent POSTs registration + metrics. Default <code className="inline-code">http://127.0.0.1:3030</code>.</td>
              </tr>
              <tr className="border-b border-border-light">
                <td className="py-2 pr-3 font-mono text-[11px] text-ink whitespace-nowrap">MACHINE_SITE</td>
                <td className="py-2 text-ink-hint">Optional free-text site tag, e.g. <code className="inline-code">lab</code> or <code className="inline-code">cloud</code>. Shown as given; machines are grouped by it.</td>
              </tr>
              <tr className="border-b border-border-light">
                <td className="py-2 pr-3 font-mono text-[11px] text-ink whitespace-nowrap">AGENT_ADVERTISE_IP</td>
                <td className="py-2 text-ink-hint">Force the management IP the agent advertises (multi-NIC override). Auto-pick prefers <code className="inline-code">wg0</code>/<code className="inline-code">tailscale0</code>.</td>
              </tr>
              <tr className="border-b border-border-light">
                <td className="py-2 pr-3 font-mono text-[11px] text-ink whitespace-nowrap">AGENT_VPN_IP</td>
                <td className="py-2 text-ink-hint">
                  Force the VPN address shown in the Machines list. Auto-detect picks <code className="inline-code">wg0</code> → <code className="inline-code">tailscale0</code> → first <code className="inline-code">utun*</code> in 10/8, 172.16/12, or 100.64/10 (CGNAT). Set this when auto-detect picks the wrong interface (rare).
                </td>
              </tr>
              <tr>
                <td className="py-2 pr-3 font-mono text-[11px] text-ink whitespace-nowrap">PUSH_INTERVAL</td>
                <td className="py-2 text-ink-hint">Metrics push cadence in ms. Default 5000.</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      {/* Appearance */}
      <section className="mb-8 animate-slide-up" style={{ animationDelay: '40ms' }}>
        <div className="fl-label mb-3">Appearance</div>
        <div className="fl-card p-5 space-y-5">
          <div className="flex items-center justify-between">
            <div>
              <div className="text-[13px] font-medium text-ink">Theme</div>
              <div className="text-[11px] text-ink-hint">Light is the design default. Dark is experimental — most surfaces theme-switch but some hardcoded colors won&apos;t.</div>
            </div>
            <div className="tab-group">
              <button onClick={() => setTheme('light')} className={clsx('tab', theme === 'light' && 'tab-active')}>Light</button>
              <button onClick={() => setTheme('dark')} className={clsx('tab', theme === 'dark' && 'tab-active')}>Dark</button>
            </div>
          </div>
          <div className="flex items-center justify-between">
            <div>
              <div className="text-[13px] font-medium text-ink">Density</div>
              <div className="text-[11px] text-ink-hint">Compact reduces card padding for denser pages.</div>
            </div>
            <div className="tab-group">
              <button onClick={() => setDensity('comfortable')} className={clsx('tab', density === 'comfortable' && 'tab-active')}>Comfortable</button>
              <button onClick={() => setDensity('compact')} className={clsx('tab', density === 'compact' && 'tab-active')}>Compact</button>
            </div>
          </div>
        </div>
      </section>

      {/* Gateway aliases */}
      <GatewayAliasesSection />

      {/* Alerts */}
      <AlertsSection />

      {/* About */}
      <section className="animate-slide-up" style={{ animationDelay: '160ms' }}>
        <div className="fl-label mb-3">About</div>
        <div className="fl-card p-5">
          <div className="space-y-2 text-[13px]">
            <div className="flex justify-between">
              <span className="text-ink-label">Version</span>
              <span className="font-mono text-ink">{APP_VERSION}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-ink-label">Framework</span>
              <span className="font-mono">Next.js 14</span>
            </div>
            <div className="flex justify-between">
              <span className="text-ink-label">Agents Online</span>
              <span className="font-mono text-status-ok">
                {machines?.filter(m => m.status === 'online').length || 0}
                <span className="text-ink-hint">/{machines?.length || 0}</span>
              </span>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}

interface AliasRow {
  alias: string;
  targetModel: string;
  note?: string;
  available: boolean;
}

// Stable gateway model names: clients configure `model: "default-chat"` once and
// the operator re-points the alias here when the underlying model changes —
// no client config ever needs touching again.
function GatewayAliasesSection() {
  const toast = useToast();
  const [aliases, setAliases] = useState<AliasRow[]>([]);
  const [servedModels, setServedModels] = useState<string[]>([]);
  const [draftAlias, setDraftAlias] = useState('');
  const [draftTarget, setDraftTarget] = useState('');
  const [saving, setSaving] = useState(false);

  const refresh = () => {
    fetch('/api/aliases')
      .then(r => r.ok ? r.json() : [])
      .then((rows: AliasRow[]) => setAliases(rows))
      .catch(() => { /* */ });
  };

  useEffect(() => {
    refresh();
    // Concrete model names for the target datalist. Aliases are filtered out —
    // the API refuses alias→alias targets anyway; don't offer them.
    fetch('/v1/models')
      .then(r => r.ok ? r.json() : { data: [] })
      .then((d: { data?: { id: string; owned_by?: string }[] }) =>
        setServedModels((d.data ?? []).filter(m => m.owned_by !== 'alias').map(m => m.id)))
      .catch(() => { /* */ });
  }, []);

  const save = async (alias: string, targetModel: string) => {
    setSaving(true);
    try {
      const res = await fetch('/api/aliases', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alias, targetModel }),
      });
      const d = await res.json();
      if (res.ok && d.ok) {
        toast.success(`${alias} → ${targetModel}`);
        setDraftAlias('');
        setDraftTarget('');
        refresh();
      } else {
        toast.error(d.error || 'Save failed');
      }
    } catch { toast.error('Save request failed'); }
    finally { setSaving(false); }
  };

  const remove = async (alias: string) => {
    const res = await fetch(`/api/aliases/${encodeURIComponent(alias)}`, { method: 'DELETE' });
    const d = await res.json().catch(() => ({}));
    if (res.ok && d.ok) {
      toast.success(`Deleted ${alias}`);
      setAliases(prev => prev.filter(a => a.alias !== alias));
    } else {
      toast.error(d.error || 'Delete failed');
    }
  };

  return (
    <section className="mb-8 animate-slide-up" style={{ animationDelay: '80ms' }}>
      <div className="fl-label mb-3">Gateway model aliases</div>
      <div className="fl-card p-5 space-y-4">
        <p className="text-[11px] text-ink-hint">
          Stable names for the <code className="inline-code">/v1</code> gateway. Point clients at an alias
          (e.g. <code className="inline-code">model: &quot;default-chat&quot;</code>) and re-target it here when you swap the
          underlying model — no client config changes needed.
        </p>

        {aliases.length > 0 && (
          <div className="space-y-1.5">
            {aliases.map(a => (
              <div key={a.alias} className="flex items-center gap-2.5 px-3 py-2 rounded-btn border border-border bg-card">
                <span
                  className={clsx('fl-dot shrink-0', a.available ? 'fl-dot-service' : 'fl-dot-err')}
                  title={a.available ? 'Target is currently served' : 'Target is not served right now — gateway calls will 404'}
                />
                <span className="font-mono text-[12px] font-semibold text-ink shrink-0">{a.alias}</span>
                <span className="text-ink-hint text-[11px] shrink-0">→</span>
                <TargetEditor
                  value={a.targetModel}
                  options={servedModels}
                  onSave={target => save(a.alias, target)}
                />
                <button onClick={() => remove(a.alias)} className="text-[10px] text-ink-hint hover:text-status-err shrink-0">✕</button>
              </div>
            ))}
          </div>
        )}

        <div className="flex items-center gap-2 border-t border-border-light pt-3">
          <input
            value={draftAlias}
            onChange={e => setDraftAlias(e.target.value)}
            placeholder="alias (e.g. default-chat)"
            className="fl-input text-xs font-mono w-44"
          />
          <span className="text-ink-hint text-[11px]">→</span>
          <input
            value={draftTarget}
            onChange={e => setDraftTarget(e.target.value)}
            placeholder="target model"
            list="alias-target-models"
            className="fl-input text-xs font-mono flex-1"
          />
          <datalist id="alias-target-models">
            {servedModels.map(m => <option key={m} value={m} />)}
          </datalist>
          <button
            onClick={() => save(draftAlias.trim(), draftTarget.trim())}
            disabled={saving || !draftAlias.trim() || !draftTarget.trim()}
            className="text-xs px-3 py-1 rounded-btn bg-ink text-card hover:opacity-90 disabled:opacity-40"
          >
            {saving ? '⋯' : 'Add'}
          </button>
        </div>
      </div>
    </section>
  );
}

// Inline target editor: shows the current target as text; click to edit with
// the served-models datalist, Enter/blur-with-change saves, Esc cancels.
function TargetEditor({ value, options, onSave }: { value: string; options: string[]; onSave: (v: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);

  if (!editing) {
    return (
      <button
        onClick={() => { setDraft(value); setEditing(true); }}
        className="font-mono text-[12px] text-ink-label truncate hover:underline text-left flex-1 min-w-0"
        title="Click to re-point this alias"
      >
        {value}
      </button>
    );
  }
  const commit = () => {
    setEditing(false);
    const next = draft.trim();
    if (next && next !== value) onSave(next);
  };
  return (
    <input
      autoFocus
      value={draft}
      onChange={e => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={e => {
        if (e.key === 'Enter') commit();
        if (e.key === 'Escape') setEditing(false);
      }}
      list="alias-target-models"
      className="fl-input text-xs font-mono flex-1 min-w-0"
    />
  );
}

function AlertsSection() {
  const toast = useToast();
  const [rules, setRules] = useState<AlertRule[]>([]);
  const [config, setConfig] = useState<PublicAlertConfig>({ hasWebhook: false, webhookHint: null, webhookResolveEnabled: true, panelShowResolvedSeconds: 0, dashboardPublicUrl: null });
  const [webhookDraft, setWebhookDraft] = useState('');
  const [publicUrlDraft, setPublicUrlDraft] = useState('');
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    fetch('/api/alerts')
      .then(r => r.ok ? r.json() : null)
      .then((snap: AlertsSnapshot | null) => {
        if (!snap) return;
        setRules(snap.rules);
        setConfig(snap.config);
        setPublicUrlDraft(snap.config.dashboardPublicUrl ?? '');
      })
      .catch(() => { /* */ });
  }, []);

  const patchRule = async (id: number, patch: Partial<AlertRule>) => {
    setRules(prev => prev.map(r => r.id === id ? { ...r, ...patch } : r));
    await fetch(`/api/alerts/rules/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
  };

  // The API never returns the saved URL (it is a secret), only a hint, so the
  // field starts empty: typing a URL replaces the saved one, Remove clears it.
  const saveWebhook = async (next: string | null) => {
    const r = await fetch('/api/alerts/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ webhookUrl: next }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { toast.error(d.error || 'Could not save the webhook. Try again.'); return; }
    setConfig(c => ({ ...c, hasWebhook: d.hasWebhook, webhookHint: d.webhookHint }));
    setWebhookDraft('');
    toast.success(next ? 'Webhook saved' : 'Webhook removed');
  };

  const savePublicUrl = async () => {
    const next = publicUrlDraft.trim() || null;
    const r = await fetch('/api/alerts/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dashboardPublicUrl: next }),
    });
    if (r.ok) { setConfig(c => ({ ...c, dashboardPublicUrl: next })); toast.success('Dashboard URL saved'); }
    else toast.error((await r.json().catch(() => ({}))).error || 'Save failed');
  };

  const toggleResolve = async () => {
    const next = !config.webhookResolveEnabled;
    setConfig(c => ({ ...c, webhookResolveEnabled: next }));
    await fetch('/api/alerts/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ webhookResolveEnabled: next }),
    });
  };

  const sendTest = async () => {
    setTesting(true);
    try {
      const r = await fetch('/api/alerts/test', { method: 'POST' });
      const d = await r.json();
      if (r.ok && d.ok) toast.success('Test alert sent');
      else toast.error(d.error || 'Test failed');
    } catch { toast.error('Test request failed'); }
    finally { setTesting(false); }
  };

  return (
    <section className="mb-8 animate-slide-up" style={{ animationDelay: '100ms' }}>
      <div className="fl-label mb-3">Alerts</div>
      <div className="fl-card p-5 space-y-5">
        {/* Webhook */}
        <div>
          <div className="text-[13px] font-medium text-ink mb-1">Webhook URL</div>
          <div className="text-[11px] text-ink-hint mb-2">
            Slack incoming webhook (also works for Discord). Must start with https://.{' '}
            {config.hasWebhook ? <>Saved: <span className="font-mono">{config.webhookHint}</span>. Paste a new URL to replace it.</> : 'No webhook saved, so alerts stay in the dashboard.'}
          </div>
          <div className="flex gap-2">
            <input
              type="text"
              value={webhookDraft}
              onChange={e => setWebhookDraft(e.target.value)}
              placeholder="https://hooks.slack.com/services/..."
              autoComplete="off"
              className="fl-input text-xs flex-1 font-mono"
            />
            <button onClick={() => saveWebhook(webhookDraft.trim())} disabled={!webhookDraft.trim()} className="text-xs px-3 py-1 rounded-btn border border-border hover:bg-card-active disabled:opacity-40">Save</button>
            {config.hasWebhook && (
              <button onClick={() => saveWebhook(null)} className="text-xs px-3 py-1 rounded-btn border border-border hover:bg-card-active">Remove</button>
            )}
            <button onClick={sendTest} disabled={testing || !config.hasWebhook} className="text-xs px-3 py-1 rounded-btn bg-ink text-card hover:opacity-90 disabled:opacity-40">
              {testing ? '⋯' : 'Test'}
            </button>
          </div>
        </div>

        <label className="flex items-center gap-2 text-[12px] text-ink-label cursor-pointer">
          <input type="checkbox" checked={config.webhookResolveEnabled} onChange={toggleResolve} className="accent-ink" />
          Also notify when alerts resolve
        </label>

        <div>
          <div className="text-[13px] font-medium text-ink mb-1">Dashboard URL for links</div>
          <div className="text-[11px] text-ink-hint mb-2">Slack messages link here (Incidents page). Empty uses PUBLIC_URL or http://localhost:3030.</div>
          <div className="flex gap-2">
            <input
              type="text"
              value={publicUrlDraft}
              onChange={e => setPublicUrlDraft(e.target.value)}
              placeholder="http://dashboard.local:3030"
              className="fl-input text-xs flex-1 font-mono"
            />
            <button onClick={savePublicUrl} className="text-xs px-3 py-1 rounded-btn border border-border hover:bg-card-active">Save</button>
          </div>
        </div>

        {/* Rules */}
        <div className="border-t border-border-light pt-4">
          <div className="text-[13px] font-medium text-ink mb-2">Rules</div>
          <div className="space-y-2">
            {rules.map(rule => <RuleRow key={rule.id} rule={rule} onPatch={p => patchRule(rule.id, p)} />)}
          </div>
        </div>
      </div>
    </section>
  );
}

function RuleRow({ rule, onPatch }: { rule: AlertRule; onPatch: (p: Partial<AlertRule>) => void }) {
  const meta = RULE_META[rule.kind];
  const isThreshold = rule.threshold != null && rule.comparison != null;

  return (
    <div className={clsx(
      'flex items-center gap-3 px-3 py-2 rounded-btn border',
      rule.enabled ? 'border-border bg-card' : 'border-border-light bg-card-alt opacity-60',
    )}>
      <input
        type="checkbox"
        checked={rule.enabled}
        onChange={e => onPatch({ enabled: e.target.checked })}
        className="accent-ink"
      />
      <div className="flex-1 min-w-0">
        <div className="text-[12px] font-medium text-ink">{meta.label}</div>
        <div className="text-[10px] text-ink-hint">{meta.description}</div>
      </div>
      {isThreshold && rule.threshold != null && (
        <div className="flex items-center gap-2 w-64">
          <input
            type="range"
            min={meta.min}
            max={meta.max}
            step={meta.step}
            value={rule.threshold}
            onChange={e => onPatch({ threshold: Number(e.target.value) })}
            className="flex-1 accent-ink"
            disabled={!rule.enabled}
          />
          <span className="font-mono text-[11px] text-ink w-14 text-right">
            {rule.comparison === 'gte' ? '≥' : '≤'} {rule.threshold}{meta.unit}
          </span>
        </div>
      )}
      <div className="flex items-center gap-1.5 w-28">
        <span className="text-[10px] text-ink-hint">sustain</span>
        <input
          type="number"
          value={rule.sustainedSeconds}
          onChange={e => onPatch({ sustainedSeconds: Math.max(0, parseInt(e.target.value) || 0) })}
          min={0}
          max={3600}
          className="w-14 bg-card-alt border border-border rounded-btn px-1.5 py-0.5 text-[11px] text-center font-mono focus:outline-none"
          disabled={!rule.enabled}
        />
        <span className="text-[10px] text-ink-hint">s</span>
      </div>
    </div>
  );
}

interface RuleMeta {
  label: string;
  description: string;
  unit: string;
  min: number;
  max: number;
  step: number;
}

const RULE_META: Record<AlertKind, RuleMeta> = {
  machine_offline: { label: 'Machine offline / agent silent', description: 'Fires when metrics push stops & heartbeat goes stale.', unit: '', min: 0, max: 0, step: 1 },
  litellm_gateway: { label: 'LiteLLM gateway degraded', description: 'A registered LiteLLM gateway (LiteLLM page) is unreachable, not ready, or reports deployments unhealthy — except targets on a machine whose agent is offline, which the machine-offline alert already covers.', unit: '', min: 0, max: 0, step: 1 },
  endpoint_missing: { label: 'Expected endpoint missing', description: 'A declared should-be-serving endpoint (machine page → Expected endpoints) has no live server while the machine is online.', unit: '', min: 0, max: 0, step: 1 },
  cpu:             { label: 'CPU usage high', description: 'Sustained CPU% across the threshold.', unit: '%', min: 50, max: 100, step: 1 },
  gpu:             { label: 'GPU usage high', description: 'Sustained GPU% across the threshold.', unit: '%', min: 50, max: 100, step: 1 },
  gpu_temp:        { label: 'GPU temperature high', description: 'GPU temperature reading (when available).', unit: '°C', min: 50, max: 100, step: 1 },
  ram:             { label: 'RAM usage high', description: 'RAM used / total ratio.', unit: '%', min: 50, max: 100, step: 1 },
  disk:            { label: 'Disk usage high', description: 'Disk used / total ratio.', unit: '%', min: 50, max: 100, step: 1 },
  incident:        { label: 'Incident detected', description: 'An agent (or the LiteLLM probe) recognised a known critical incident: stale pm2 session, crash loop, taken port, zombie model. Fix it from the Incidents page.', unit: '', min: 0, max: 0, step: 1 },
};
