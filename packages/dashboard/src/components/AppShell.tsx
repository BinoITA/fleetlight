'use client';

import { useEffect } from 'react';
import { usePathname } from 'next/navigation';
import Sidebar from '@/components/Sidebar';
import { ToastProvider } from '@/components/Toast';
import { PasswordProvider } from '@/components/PasswordModal';
import CommandPalette from '@/components/CommandPalette';
import VersionBanner from '@/components/VersionBanner';
import { AlertsProvider } from '@/components/alerts/AlertsContext';
import NotificationsPanel from '@/components/alerts/NotificationsPanel';

const SESSION_CHECK_MS = 60_000;

// A dashboard tab stays open for days, and a session lasts 7 days. When it ends,
// the live streams just stop, which would leave stale numbers on screen. So
// check once a minute and when the tab comes back, and go to sign-in on 401.
function useSessionWatch(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    const check = () => {
      if (document.visibilityState !== 'visible') return;
      fetch('/api/auth/session', { cache: 'no-store' })
        .then(r => {
          if (r.status === 401) {
            window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
          }
        })
        .catch(() => { /* offline or restarting: try again later */ });
    };
    const timer = setInterval(check, SESSION_CHECK_MS);
    document.addEventListener('visibilitychange', check);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', check); };
  }, [enabled]);
}

// The signed-in app frame: sidebar, alerts stream, command palette. The login
// page renders bare, because everything in the frame calls APIs that answer
// 401 until you sign in.
export default function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const isLogin = pathname === '/login';
  useSessionWatch(!isLogin);
  if (isLogin) return <>{children}</>;

  return (
    <ToastProvider>
      <AlertsProvider>
        <PasswordProvider>
          <div className="flex min-h-screen bg-page">
            <Sidebar />
            <main className="fl-main">
              {children}
            </main>
          </div>
          <CommandPalette />
          <NotificationsPanel />
          <VersionBanner />
        </PasswordProvider>
      </AlertsProvider>
    </ToastProvider>
  );
}
