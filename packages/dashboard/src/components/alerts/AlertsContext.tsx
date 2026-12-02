'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useToast } from '@/components/Toast';
import type { AlertState } from '@/lib/alerts/types';

interface AlertsContextValue {
  active: AlertState[];
  open: boolean;
  setOpen: (v: boolean) => void;
}

const Ctx = createContext<AlertsContextValue | null>(null);

export function AlertsProvider({ children }: { children: React.ReactNode }) {
  const [active, setActive] = useState<AlertState[]>([]);
  const [open, setOpen] = useState(false);
  const toast = useToast();

  // Track previously-seen alert IDs so we only toast on the rising edge.
  const seenIds = useRef<Set<number>>(new Set());
  const initialized = useRef(false);

  const handleSnapshot = useCallback((next: AlertState[]) => {
    setActive(next);

    if (!initialized.current) {
      // Don't toast for alerts already firing when the page loaded.
      initialized.current = true;
      seenIds.current = new Set(next.map(a => a.id));
      return;
    }

    const nextIds = new Set(next.map(a => a.id));
    for (const a of next) {
      if (seenIds.current.has(a.id)) continue;
      // New rising-edge alert — toast it.
      const label = `[${a.machineName ?? 'system'}] ${a.message}`;
      if (a.severity === 'critical') toast.error(label);
      else if (a.severity === 'warn') toast.info(label);
      else toast.success(label);
    }
    seenIds.current = nextIds;
  }, [toast]);

  useEffect(() => {
    let source: EventSource | null = null;
    let cancelled = false;
    let backoff = 2000;

    function connect() {
      if (cancelled) return;
      source = new EventSource('/api/alerts/stream');
      source.onmessage = e => {
        try {
          const data = JSON.parse(e.data);
          if (Array.isArray(data?.active)) handleSnapshot(data.active);
          backoff = 2000;
        } catch { /* skip */ }
      };
      source.onerror = () => {
        source?.close();
        source = null;
        if (!cancelled) setTimeout(connect, backoff);
        backoff = Math.min(30_000, backoff * 2);
      };
    }
    connect();
    return () => { cancelled = true; source?.close(); };
  }, [handleSnapshot]);

  return (
    <Ctx.Provider value={{ active, open, setOpen }}>
      {children}
    </Ctx.Provider>
  );
}

export function useAlerts() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useAlerts must be used inside AlertsProvider');
  return ctx;
}
