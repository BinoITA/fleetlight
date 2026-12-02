'use client';

import { useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import type { Incident, IncidentFix, IncidentPortBusy, IncidentRun } from '@fleetlight/shared';

const FINAL = new Set(['succeeded', 'failed', 'verify-failed']);

export default function FixDialog({ machineId, machineName, incident, fix, onClose, onDone }: {
  machineId: string;
  machineName: string;
  incident: Incident;
  fix: IncidentFix;
  onClose: () => void;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState<IncidentPortBusy[] | null>(null);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [run, setRun] = useState<IncidentRun | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (!fix.touchesModels || !incident.ports?.length) return;
    fetch(`/api/incidents/${encodeURIComponent(machineId)}/precheck?ports=${incident.ports.join(',')}`)
      .then(r => (r.ok ? r.json() : []))
      .then((d: IncidentPortBusy[]) => setBusy(Array.isArray(d) ? d : []))
      .catch(() => setBusy([]));
  }, [machineId, fix.touchesModels, incident.ports]);

  useEffect(() => () => { if (timer.current) clearInterval(timer.current); }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !submitting && (!run || FINAL.has(run.status))) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, submitting, run]);

  const poll = (runId: string) => {
    timer.current = setInterval(async () => {
      try {
        const r = await fetch(`/api/incidents/${encodeURIComponent(machineId)}/runs/${runId}`);
        if (!r.ok) return;
        const next = await r.json() as IncidentRun;
        setRun(next);
        if (FINAL.has(next.status)) {
          if (timer.current) clearInterval(timer.current);
          onDone();
        }
      } catch { /* keep polling */ }
    }, 2_000);
  };

  const submit = async () => {
    setSubmitting(true);
    setError(null);
    try {
      const r = await fetch(`/api/incidents/${encodeURIComponent(machineId)}/fix`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ incidentKey: incident.key, fixId: fix.id, ...(fix.needsPassword ? { password } : {}) }),
      });
      const data = await r.json().catch(() => ({})) as { runId?: string; run?: IncidentRun; error?: string };
      if (r.status === 202 && data.runId) {
        setPassword('');
        if (data.run) setRun(data.run);
        poll(data.runId);
      } else {
        setError(data.error ?? `HTTP ${r.status}`);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  const running = run != null && !FINAL.has(run.status);
  const anyBusy = busy?.some(b => (b.busy ?? 0) > 0);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => { if (!running && !submitting) onClose(); }}>
      <div className="bg-card border border-border rounded-modal w-full max-w-xl max-h-[90vh] overflow-auto shadow-2xl" onClick={e => e.stopPropagation()}>
        <div className="bg-ink text-card rounded-t-modal px-5 py-3">
          <div className="text-[14px] font-semibold">{fix.label}</div>
          <div className="text-[11px] opacity-80">{machineName} · {incident.title}</div>
        </div>
        <div className="p-5 space-y-4">
          <p className="text-[12px] text-ink-label">{fix.description}</p>

          <div>
            <div className="fl-label mb-1">Will run</div>
            <pre className="p-2 rounded-btn bg-card-alt border border-border-light text-[11px] font-mono text-ink whitespace-pre-wrap">{fix.commands.join('\n')}</pre>
          </div>

          {fix.touchesModels && (
            <div>
              <div className="fl-label mb-1">Requests in progress</div>
              {busy == null ? <div className="text-[11px] text-ink-hint">checking…</div> : busy.length === 0 ? (
                <div className="text-[11px] text-ink-hint">No port to check.</div>
              ) : (
                <ul className="space-y-0.5 text-[11px] font-mono">
                  {busy.map(b => (
                    <li key={b.port} className={clsx((b.busy ?? 0) > 0 ? 'text-status-warn' : 'text-ink-label')}>:{b.port} {b.backend ?? ''} — {b.detail}</li>
                  ))}
                </ul>
              )}
              {anyBusy && <div className="text-[11px] text-status-warn mt-1">Someone is using this model right now; the fix will cut their request.</div>}
            </div>
          )}

          {fix.needsPassword && !run && (
            <div>
              <div className="fl-label mb-1">sudo password for {machineName}</div>
              <input type="password" value={password} onChange={e => setPassword(e.target.value)} className="fl-input w-full" autoFocus
                onKeyDown={e => { if (e.key === 'Enter' && password) void submit(); }} />
              <div className="text-[10px] text-ink-hint mt-1">Sent once to the agent for this fix, never stored or logged.</div>
            </div>
          )}

          {error && <div className="text-[12px] text-status-err">{error}</div>}

          {run && (
            <div>
              <div className="fl-label mb-1">Progress — {run.status}</div>
              <ol className="space-y-1">
                {run.steps.map((s, i) => (
                  <li key={i} className="text-[11px]">
                    <span className={clsx('font-mono mr-2', s.ok === true ? 'text-status-ok' : s.ok === false ? 'text-status-err' : 'text-ink-hint')}>{s.ok === true ? '✓' : s.ok === false ? '✗' : '…'}</span>
                    <span className="text-ink">{s.label}</span>
                    {s.output && <pre className="mt-1 ml-5 text-[10px] font-mono text-ink-hint whitespace-pre-wrap max-h-32 overflow-auto">{s.output}</pre>}
                  </li>
                ))}
              </ol>
              {run.verify && (
                <div className={clsx('mt-2 text-[11px]', run.verify.ok ? 'text-status-ok' : 'text-status-err')}>
                  {run.verify.ok ? 'Verified: ' : 'Check failed: '}{run.verify.details.join('; ')}
                </div>
              )}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <button onClick={onClose} disabled={running || submitting} className="fl-btn fl-btn-secondary text-[11px] disabled:opacity-40">{run && !running ? 'Close' : 'Cancel'}</button>
            {!run && (
              <button onClick={() => void submit()} disabled={submitting || (fix.needsPassword && !password)} className="fl-btn fl-btn-primary text-[11px] disabled:opacity-40">
                {submitting ? 'Starting…' : 'Run fix'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
