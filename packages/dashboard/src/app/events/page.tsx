'use client';

import { usePolling, formatTimeAgo } from '@/lib/hooks';
import { useState } from 'react';
import clsx from 'clsx';
import EmptyState from '@/components/EmptyState';

interface EventEntry {
  id: number;
  kind: string;
  target: string | null;
  machineName: string | null;
  ok: boolean;
  payload: unknown;
  createdAt: string;
}

async function fetchEvents(): Promise<EventEntry[]> {
  const res = await fetch('/api/events?limit=200');
  return res.ok ? res.json() : [];
}

export default function EventsPage() {
  const { data: events, loading } = usePolling(fetchEvents, 5000);
  const [filter, setFilter] = useState<'all' | 'model' | 'service' | 'docker'>('all');
  const [search, setSearch] = useState('');

  const all = events || [];
  const filtered = all.filter(e => {
    if (filter !== 'all' && !e.kind.startsWith(filter)) return false;
    if (search) {
      const q = search.toLowerCase();
      if (!e.kind.toLowerCase().includes(q) &&
          !e.target?.toLowerCase().includes(q) &&
          !e.machineName?.toLowerCase().includes(q)) return false;
    }
    return true;
  });

  return (
    <div className="max-w-[1100px]">
      <div className="mb-5 animate-fade-in">
        <h1 className="font-display text-2xl font-bold tracking-tight">Activity Log</h1>
        <p className="text-ink-label text-sm mt-1">
          Every launch, stop, and service action that ran through the dashboard.
        </p>
      </div>

      <div className="flex items-center gap-3 mb-4 animate-slide-up">
        <div className="tab-group">
          <button onClick={() => setFilter('all')} className={clsx('tab', filter === 'all' && 'tab-active')}>All</button>
          <button onClick={() => setFilter('model')} className={clsx('tab', filter === 'model' && 'tab-active')}>Models</button>
          <button onClick={() => setFilter('service')} className={clsx('tab', filter === 'service' && 'tab-active')}>Services</button>
          <button onClick={() => setFilter('docker')} className={clsx('tab', filter === 'docker' && 'tab-active')}>Docker</button>
        </div>
        <div className="flex-1" />
        <input
          type="text"
          placeholder="Search kind, target, machine…"
          value={search}
          onChange={e => setSearch(e.target.value)}
          className="bg-card border border-border rounded-btn px-3 py-1.5 text-xs text-ink w-64 focus:outline-none focus:border-focus"
        />
      </div>

      <div className="fl-card p-0 overflow-hidden">
        <div className="max-h-[calc(100vh-260px)] overflow-auto">
          {loading && all.length === 0 ? (
            <div className="px-5 py-8 text-center text-ink-hint text-sm">Loading…</div>
          ) : filtered.length === 0 ? (
            <EmptyState title="No events match" hint="Try clearing the search or picking a wider kind filter." />
          ) : (
            <table className="w-full text-[12px]">
              <thead className="sticky top-0 bg-card-active z-10">
                <tr className="border-b border-border">
                  <th className="px-4 py-2 text-left fl-label w-28">When</th>
                  <th className="px-3 py-2 text-left fl-label w-44">Kind</th>
                  <th className="px-3 py-2 text-left fl-label">Target</th>
                  <th className="px-3 py-2 text-left fl-label w-32">Machine</th>
                  <th className="px-3 py-2 text-left fl-label w-12"></th>
                </tr>
              </thead>
              <tbody>
                {filtered.map(e => (
                  <tr key={e.id} className={clsx('border-b border-border/20', !e.ok && 'bg-status-err-bg/40')}>
                    <td className="px-4 py-1.5 font-mono text-[10px] text-ink-hint">{formatTimeAgo(e.createdAt)}</td>
                    <td className="px-3 py-1.5 font-mono text-ink">{e.kind}</td>
                    <td className="px-3 py-1.5 truncate max-w-[400px] text-ink-label" title={e.target || ''}>{e.target || '—'}</td>
                    <td className="px-3 py-1.5 text-ink-label">{e.machineName || '—'}</td>
                    <td className="px-3 py-1.5">
                      <span className={clsx('led', e.ok ? 'led-ok' : 'led-off')} style={{ background: e.ok ? undefined : '#B91C1C' }} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}
