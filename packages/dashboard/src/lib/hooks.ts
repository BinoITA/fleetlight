'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { dbTimestampToDate } from './chartSeries';

export function usePolling<T>(
  fetcher: () => Promise<T>,
  interval = 5000,
  options: { hiddenInterval?: number; pauseWhenHidden?: boolean } = {},
): { data: T | null; error: Error | null; loading: boolean; refresh: () => Promise<void> } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(true);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  // Imperative refresh (after a mutation the user just made) — bound to the
  // current effect's poll() below so it shares the in-flight guard.
  const pollRef = useRef<() => Promise<void>>(async () => {});
  const refresh = useCallback(() => pollRef.current(), []);

  // Tab-visibility-aware polling: when the page isn't visible, either pause
  // entirely or fall back to a slower interval (default: 5x slower, capped 60s).
  // Saves bandwidth + agent load when the dashboard is buried in another tab.
  const hiddenInterval = options.hiddenInterval ?? Math.min(60_000, interval * 5);
  const pauseWhenHidden = options.pauseWhenHidden ?? false;

  useEffect(() => {
    let mounted = true;
    let timer: ReturnType<typeof setInterval> | null = null;
    let lastFireAt = 0;
    // Skip overlapping polls: if a fetch is slower than the interval, the next tick
    // would otherwise fire on top, and stale completions could clobber fresh data
    // because setData runs in arrival order. With this guard, slow agents just get
    // less frequent polls — no wedged state.
    let inflight = false;

    async function poll() {
      if (inflight) return;
      inflight = true;
      lastFireAt = Date.now();
      try {
        const result = await fetcherRef.current();
        if (mounted) {
          setData(result);
          setError(null);
          setLoading(false);
        }
      } catch (err) {
        if (mounted) {
          setError(err instanceof Error ? err : new Error('Fetch failed'));
          setLoading(false);
        }
      } finally {
        inflight = false;
      }
    }

    function setSchedule(intervalMs: number | null) {
      if (timer) { clearInterval(timer); timer = null; }
      if (intervalMs == null) return;
      timer = setInterval(poll, intervalMs);
    }

    function applyVisibility() {
      const hidden = typeof document !== 'undefined' && document.hidden;
      if (hidden && pauseWhenHidden) {
        setSchedule(null);
        return;
      }
      setSchedule(hidden ? hiddenInterval : interval);
      // If we just came back to foreground and haven't fired in a while, force a refresh.
      if (!hidden && Date.now() - lastFireAt > interval) poll();
    }

    pollRef.current = poll;
    poll();
    applyVisibility();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', applyVisibility);
    }
    return () => {
      mounted = false;
      if (timer) clearInterval(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', applyVisibility);
      }
    };
  }, [interval, hiddenInterval, pauseWhenHidden]);

  return { data, error, loading, refresh };
}

// Persists a small piece of UI state (string-serializable) into the URL's search params.
// Reads on mount; writes via router.replace (no scroll, no history clutter).
export function useUrlState<T extends string>(
  key: string,
  defaultValue: T,
): [T, (v: T) => void] {
  // We can't import next/navigation at the module level inside a generic hook the same way
  // server components import it — but since this hook is 'use client' (parent file is), it's fine.
  // Lazy import via require would be awkward; instead, callers pass useSearchParams/useRouter
  // explicitly when they need this. So we use plain window.history below.
  const [value, setValue] = useState<T>(() => {
    if (typeof window === 'undefined') return defaultValue;
    const params = new URLSearchParams(window.location.search);
    const raw = params.get(key);
    return (raw as T) || defaultValue;
  });

  const update = useCallback((next: T) => {
    setValue(next);
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    if (next === defaultValue) url.searchParams.delete(key);
    else url.searchParams.set(key, next);
    window.history.replaceState({}, '', url.toString());
  }, [key, defaultValue]);

  return [value, update];
}

export function useSSE(
  url: string | null,
  onMessage: (data: string) => void,
  onError?: (err: Event) => void,
): { close: () => void } {
  const sourceRef = useRef<EventSource | null>(null);

  useEffect(() => {
    if (!url) return;

    const source = new EventSource(url);
    sourceRef.current = source;

    source.onmessage = (event) => {
      onMessage(event.data);
    };

    source.onerror = (event) => {
      onError?.(event);
      source.close();
    };

    return () => {
      source.close();
      sourceRef.current = null;
    };
  }, [url]);

  const close = useCallback(() => {
    sourceRef.current?.close();
    sourceRef.current = null;
  }, []);

  return { close };
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

// A database time (SQLite's zone-less UTC or ISO with a zone, read by
// lib/chartSeries.ts dbTimestampToDate) as "12s ago", "3m ago" and so on.
export function formatTimeAgo(dateStr: string): string {
  const now = Date.now();
  const then = dbTimestampToDate(dateStr).getTime();
  const diff = Math.floor((now - then) / 1000);

  if (diff < 5) return 'just now';
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}
