'use client';

import { useState } from 'react';
import { usePolling } from '@/lib/hooks';
import { APP_VERSION, APP_VERSION_SHORT } from '@/lib/version';

// After a deploy, tabs opened against the previous build keep running stale
// JS whose lazy-loaded chunks no longer exist on the server — the page
// quietly freezes on the next navigation. Both the
// client bundle and /api/health inline APP_VERSION at build time, so a
// mismatch between "what this tab was built from" and "what the server
// reports" means exactly one thing: a new build is live and this tab is due
// for a refresh.
//
// usePolling is deliberately the transport: its refresh-on-tab-return is the
// prime detection moment (deploys happen while tabs sit in the background).

async function fetchServerVersion(): Promise<string | null> {
  // Local dev rebuilds in place and both sides always read 'dev' — no signal
  // to compare, so don't poll for one.
  if (APP_VERSION === 'dev') return null;
  try {
    // A degraded (503) health response still carries the version — mid-deploy
    // wobble shouldn't suppress detection, so parse regardless of status.
    const res = await fetch('/api/health', { cache: 'no-store' });
    const data = await res.json();
    return typeof data.version === 'string' && data.version !== 'dev' ? data.version : null;
  } catch {
    // Server unreachable (restarting) — stay quiet; the next tick retries.
    return null;
  }
}

export default function VersionBanner() {
  const { data: serverVersion } = usePolling(fetchServerVersion, 60_000);
  const [dismissed, setDismissed] = useState(false);

  if (dismissed || !serverVersion || serverVersion === APP_VERSION) return null;

  const serverShort = serverVersion.split('-')[0];
  return (
    <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[95] flex items-center gap-3 px-4 py-2 rounded-modal border border-status-info/40 bg-card shadow-2xl animate-slide-up">
      <span className="fl-dot fl-dot-service shrink-0" />
      <span className="text-[12px] text-ink">
        New version deployed — this tab is on <code className="font-mono text-[11px] text-ink-hint">{APP_VERSION_SHORT}</code>,
        the server is on <code className="font-mono text-[11px] text-ink">{serverShort}</code>.
      </span>
      <button
        onClick={() => window.location.reload()}
        className="text-[11px] px-3 py-1 rounded-btn bg-ink text-card hover:opacity-90 font-medium shrink-0"
      >
        Refresh
      </button>
      <button
        onClick={() => setDismissed(true)}
        className="text-[11px] text-ink-hint hover:text-ink shrink-0"
        title="Dismiss for this tab"
      >
        ✕
      </button>
    </div>
  );
}
