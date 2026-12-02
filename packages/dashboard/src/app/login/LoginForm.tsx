'use client';

import { useEffect, useState } from 'react';
import { useBrand } from '@/components/BrandProvider';

export default function LoginForm({ next, demoMode }: { next: string; demoMode: boolean }) {
  const brand = useBrand();
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // A link from another site (Slack, say) arrives without the SameSite=Strict
  // cookie, so a signed-in user lands here. This same-origin request does
  // carry the cookie: if the session is fine, go straight on.
  useEffect(() => {
    fetch('/api/auth/session', { cache: 'no-store' })
      .then(r => { if (r.ok) window.location.replace(next); })
      .catch(() => { /* offline: show the form */ });
  }, [next]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      if (r.ok) {
        // A full navigation, so the server renders the signed-in frame.
        window.location.assign(next);
        return;
      }
      const d = await r.json().catch(() => ({}));
      setError(d.error || 'Sign-in failed. Try again.');
      setPassword('');
    } catch {
      setError('Cannot reach the dashboard. Check your connection, then try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="fl-card w-full max-w-sm p-6 space-y-4">
      <div>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {brand.logo && <img src={brand.logo} alt={brand.name} className="max-h-10 w-auto mb-3" />}
        <h1 className="text-lg font-semibold text-ink">Sign in to {brand.name}</h1>
        <p className="text-[12px] text-ink-hint mt-1">Enter the admin password set when the dashboard was installed.</p>
      </div>

      {demoMode && (
        <div className="text-[12px] rounded-btn border border-border px-3 py-2 bg-status-info-bg text-ink">
          Demo mode: the password is demo
        </div>
      )}

      <label className="block">
        <span className="fl-label">Password</span>
        <input
          type="password"
          name="password"
          autoComplete="current-password"
          autoFocus
          value={password}
          onChange={e => setPassword(e.target.value)}
          className="fl-input w-full mt-1"
        />
      </label>

      {error && <p role="alert" className="text-[12px] text-ink-red">{error}</p>}

      <button
        type="submit"
        disabled={!password || busy}
        className="w-full text-sm px-3 py-2 rounded-btn bg-ink text-card hover:opacity-90 disabled:opacity-40"
      >
        {busy ? 'Signing in…' : 'Sign in'}
      </button>
    </form>
  );
}
