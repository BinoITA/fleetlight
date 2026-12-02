'use client';

import { createContext, useContext, useState, useCallback, useMemo, ReactNode } from 'react';
import clsx from 'clsx';

interface Toast { id: number; message: string; type: 'success' | 'error' | 'info'; }
interface ToastContextValue { success: (m: string) => void; error: (m: string) => void; info: (m: string) => void; }
const ToastContext = createContext<ToastContextValue | null>(null);

let nextId = 0;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const remove = useCallback((id: number) => setToasts(prev => prev.filter(t => t.id !== id)), []);
  const push = useCallback((message: string, type: Toast['type']) => {
    const id = ++nextId;
    setToasts(prev => [...prev, { id, message, type }]);
    setTimeout(() => remove(id), 4000);
  }, [remove]);

  // Stable identity: consumers depend on the context value (e.g. AlertsContext
  // keys its SSE effect on `toast`), so a fresh object per render would tear
  // down and reopen the alerts stream on every toast anywhere in the app.
  const value = useMemo<ToastContextValue>(
    () => ({ success: m => push(m, 'success'), error: m => push(m, 'error'), info: m => push(m, 'info') }),
    [push],
  );

  return (
    <ToastContext.Provider value={value}>
      {children}
      {/* A live region, always mounted so screen readers pick up each toast
          ("Copied …") as it is added. The glyphs are decoration. */}
      <div role="status" aria-live="polite" className="fixed bottom-4 right-4 z-50 flex flex-col gap-2 pointer-events-none">
        {toasts.map(t => (
          <div key={t.id} className={clsx(
            'fl-toast pointer-events-auto min-w-[220px] max-w-sm flex items-center gap-2',
            t.type === 'success' && 'fl-toast-success',
            t.type === 'error' && 'fl-toast-error',
            t.type === 'info' && 'fl-toast-info',
          )}>
            <span aria-hidden>{t.type === 'success' ? '✓' : t.type === 'error' ? '×' : '●'}</span>
            <span className="flex-1">{t.message}</span>
            <button onClick={() => remove(t.id)} className="opacity-60 hover:opacity-100 ml-2" aria-label="Dismiss">×</button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used within ToastProvider');
  return ctx;
}
