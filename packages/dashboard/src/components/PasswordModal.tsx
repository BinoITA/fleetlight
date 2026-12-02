'use client';

import { createContext, useContext, useState, useCallback, useRef, useEffect, ReactNode } from 'react';

interface PasswordContextValue {
  getPassword: (machineId: string, machineName: string) => Promise<string | null>;
  clearPassword: (machineId: string) => void;
  clearAll: () => void;
}

const PasswordContext = createContext<PasswordContextValue | null>(null);

interface PendingPrompt { machineId: string; machineName: string; resolve: (pw: string | null) => void; }

export function PasswordProvider({ children }: { children: ReactNode }) {
  const passwordsRef = useRef<Map<string, string>>(new Map());
  const [pending, setPending] = useState<PendingPrompt | null>(null);
  const [input, setInput] = useState('');

  const getPassword = useCallback((machineId: string, machineName: string): Promise<string | null> => {
    const cached = passwordsRef.current.get(machineId);
    if (cached) return Promise.resolve(cached);
    return new Promise(resolve => { setPending({ machineId, machineName, resolve }); setInput(''); });
  }, []);

  const clearPassword = useCallback((id: string) => passwordsRef.current.delete(id), []);
  const clearAll = useCallback(() => passwordsRef.current.clear(), []);

  const submit = () => { if (!input || !pending) return; passwordsRef.current.set(pending.machineId, input); pending.resolve(input); setPending(null); setInput(''); };
  const cancel = () => { if (!pending) return; pending.resolve(null); setPending(null); setInput(''); };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && pending) cancel(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pending]);

  return (
    <PasswordContext.Provider value={{ getPassword, clearPassword, clearAll }}>
      {children}
      {pending && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30">
          <div className="bg-card border border-border rounded-modal p-5 w-full max-w-sm mx-4" style={{ boxShadow: '0 4px 12px rgba(0,0,0,0.15)' }}>
            {/* Fleetlight UI modal: dark header */}
            <div className="bg-ink text-card rounded-t-modal -m-5 mb-4 px-5 py-3">
              <div className="text-[14px] font-semibold">Authentication</div>
            </div>
            <p className="text-body-sm text-ink-label mb-4">
              Enter sudo password for <span className="text-ink font-medium">{pending.machineName}</span>
            </p>
            <input
              type="password" value={input}
              onChange={e => setInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') submit(); }}
              autoFocus placeholder="Password"
              className="fl-input w-full"
            />
            <p className="text-[10px] text-ink-hint mt-2">In-memory only. Cleared on tab close.</p>
            <div className="flex justify-end gap-2 mt-4">
              <button onClick={cancel} className="fl-btn fl-btn-secondary text-[11px]">Cancel</button>
              <button onClick={submit} disabled={!input} className="fl-btn fl-btn-primary text-[11px] disabled:opacity-40">Submit</button>
            </div>
          </div>
        </div>
      )}
    </PasswordContext.Provider>
  );
}

export function usePasswordSession(): PasswordContextValue {
  const ctx = useContext(PasswordContext);
  if (!ctx) throw new Error('usePasswordSession must be used within PasswordProvider');
  return ctx;
}
