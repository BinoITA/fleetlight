'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { usePolling } from '@/lib/hooks';
import clsx from 'clsx';
import type { MachineStatus } from '@fleetlight/shared';
import NotificationsBell from './alerts/NotificationsBell';
import { useTheme } from './ThemeProvider';
import { useBrand } from './BrandProvider';
import { usePasswordSession } from './PasswordModal';
import { APP_VERSION, APP_VERSION_SHORT } from '@/lib/version';
import type { IncidentSummary } from '@/lib/incidents/types';
import { sortMachines } from '@/lib/machineOrder';
import { countByState, isCompactFleet, statusDotClass } from '@/lib/fleetView';
import FleetStatusSummary from './fleet/FleetStatusSummary';

interface NavItem { href: string; label: string; abbr: string; }
interface NavGroup { heading: string; items: NavItem[]; }

// Grouped so Workspace surfaces (the things you USE) sit above System surfaces
// (the things you INSPECT). Within each group: most-trafficked first.
const navGroups: NavGroup[] = [
  {
    heading: 'Workspace',
    items: [
      { href: '/', label: 'Overview', abbr: 'OV' },
      { href: '/incidents', label: 'Incidents', abbr: 'IN' },
      { href: '/models', label: 'Models', abbr: 'MD' },
      { href: '/machines', label: 'Machines', abbr: 'MC' },
      { href: '/litellm', label: 'LiteLLM', abbr: 'LL' },
      { href: '/analytics', label: 'Analytics', abbr: 'AN' },
    ],
  },
  {
    heading: 'System',
    items: [
      { href: '/services', label: 'Services', abbr: 'SV' },
      { href: '/active-services', label: 'Active Services', abbr: 'AS' },
      { href: '/processes', label: 'Processes', abbr: 'PR' },
      // Was "Activity" — renamed because there's also an Activity feed on Overview
      // and we kept getting confused about which one Sidebar pointed at.
      { href: '/events', label: 'Audit log', abbr: 'AU' },
      { href: '/docs', label: 'Docs', abbr: 'DC' },
      { href: '/api-docs', label: 'API Docs', abbr: 'AP' },
      { href: '/settings', label: 'Settings', abbr: 'ST' },
    ],
  },
];

async function fetchMachines(): Promise<MachineStatus[]> {
  const res = await fetch('/api/machines');
  if (!res.ok) return [];
  // Same order as the Overview cards (lib/machineOrder.ts), not the API's byte order.
  return sortMachines(await res.json());
}

async function fetchIncidentSummary(): Promise<IncidentSummary> {
  const res = await fetch('/api/incidents?summary=1');
  return res.ok ? res.json() : { open: 0, critical: 0 };
}

const SIDEBAR_KEY = 'fleetlight:sidebar';

export default function Sidebar() {
  const pathname = usePathname();
  const brand = useBrand();
  const { clearAll: clearSudoPasswords } = usePasswordSession();
  // 15s, not 5s: this list only drives the online/offline dots, and 15s is
  // the 'live' status threshold anyway — nothing here can change faster.
  // Pages that need 5s freshness poll (or stream) on their own; the sidebar
  // stacking a second 5s /api/machines poll on top was pure redundancy.
  const { data: machines, loading } = usePolling(fetchMachines, 15000);
  const { data: incidentSummary } = usePolling(fetchIncidentSummary, 15000);
  const { theme, density, setTheme, setDensity } = useTheme();
  const [collapsed, setCollapsed] = useState(false);

  // Persisted in localStorage; the data-sidebar attribute on <html> drives the
  // width var so CSS handles the transition without a layout-thrash JS resize.
  useEffect(() => {
    const stored = typeof window !== 'undefined' ? localStorage.getItem(SIDEBAR_KEY) : null;
    if (stored === 'collapsed') setCollapsed(true);
  }, []);
  useEffect(() => {
    document.documentElement.setAttribute('data-sidebar', collapsed ? 'collapsed' : 'expanded');
  }, [collapsed]);

  const toggleCollapsed = () => {
    const next = !collapsed;
    setCollapsed(next);
    localStorage.setItem(SIDEBAR_KEY, next ? 'collapsed' : 'expanded');
  };

  // The session cookie is stateless: this ends the session in this browser.
  // Cached sudo passwords live in memory here, so drop them first.
  const logout = async () => {
    clearSudoPasswords();
    try { await fetch('/api/auth/logout', { method: 'POST' }); } catch { /* go to the sign-in page anyway */ }
    window.location.assign('/login');
  };

  const openCommandPalette = () => {
    window.dispatchEvent(new CustomEvent('commandPalette:open'));
  };

  const totalCount = machines?.length ?? 0;
  // A large fleet (lib/fleetView.ts) gets a status summary instead of one row
  // per machine.
  const compact = isCompactFleet(totalCount);
  // Online means live (lib/fleetView.ts fleetState), at every fleet size:
  // lagging machines are counted on their own, as in the status summary and
  // on the Machines page.
  const onlineCount = countByState(machines ?? []).online;

  return (
    <aside className="fl-sidebar flex flex-col h-screen sticky top-0">
      {/* Logo + collapse handle */}
      <div className={clsx('flex items-center', collapsed ? 'px-3 pt-5 pb-4 justify-center' : 'px-5 pt-5 pb-4 justify-between')}>
        <Link href="/" className="block min-w-0" title={brand.name}>
          {collapsed ? (
            <div className="text-page-title font-semibold text-ink leading-none">{brand.shortName}</div>
          ) : (
            <>
              {brand.logo ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={brand.logo} alt={brand.name} className="max-h-8 max-w-[150px] w-auto" />
              ) : (
                <div className="text-page-title font-semibold text-ink leading-tight">{brand.name}</div>
              )}
              <div className="fl-label-hint mt-0.5">{brand.tagline}</div>
            </>
          )}
        </Link>
        <button
          onClick={toggleCollapsed}
          data-collapsed-hide
          title="Collapse sidebar"
          className="text-ink-hint hover:text-ink text-[13px] leading-none px-1 py-1 rounded-btn hover:bg-card-active transition-colors"
        >
          {/* Chevron that always faces "in" — left when expanded, right when not. */}
          {collapsed ? '›' : '‹'}
        </button>
      </div>

      {/* Collapsed: dedicated expand button (the logo doesn't have room to share). */}
      <button
        data-collapsed-only
        onClick={toggleCollapsed}
        title="Expand sidebar"
        className="mx-2 mb-2 items-center justify-center text-ink-hint hover:text-ink hover:bg-card-active rounded-btn py-1 text-[13px] leading-none transition-colors"
      >›</button>

      {/* ⌘K Search affordance — was invisible before, kept getting rediscovered by accident. */}
      <button
        onClick={openCommandPalette}
        className={clsx(
          'mx-3 mb-3 flex items-center gap-2 rounded-btn border border-border text-body-sm text-ink-label hover:bg-card-alt hover:text-ink transition-colors',
          collapsed ? 'justify-center px-0 py-1.5' : 'px-3 py-1.5',
        )}
        title="Search (⌘K)"
      >
        <SearchIcon className="w-3.5 h-3.5 flex-shrink-0" />
        <span data-collapsed-hide className="flex-1 text-left">Search…</span>
        <span data-collapsed-hide className="font-mono text-[10px] text-ink-hint">⌘K</span>
      </button>

      {/* Navigation — grouped */}
      <nav className="flex-1 px-3 overflow-y-auto">
        {navGroups.map((group, gi) => (
          <div key={group.heading} className={clsx(gi > 0 && 'mt-4')}>
            <div data-collapsed-hide className="fl-label px-3 mb-2">{group.heading}</div>
            {group.items.map((item) => {
              const isActive = item.href === '/'
                ? pathname === '/'
                : pathname.startsWith(item.href);

              return (
                <Link
                  key={item.href}
                  href={item.href}
                  title={collapsed ? item.label : undefined}
                  className={clsx(
                    'block rounded-btn text-body-sm mb-0.5 transition-colors',
                    collapsed ? 'px-2 py-2 text-center font-mono text-[10px] tracking-wider' : 'px-3 py-2',
                    isActive
                      ? 'bg-ink text-card font-semibold'
                      : 'text-ink-hint hover:bg-card-active',
                  )}
                >
                  {collapsed ? item.abbr : item.label}
                  {item.href === '/incidents' && (incidentSummary?.open ?? 0) > 0 && (
                    <span className={clsx('ml-1.5 inline-flex min-w-[16px] justify-center rounded-full px-1 text-[10px] font-mono leading-4',
                      (incidentSummary?.critical ?? 0) > 0 ? 'bg-status-err text-card' : 'bg-status-warn text-card')}>
                      {incidentSummary?.open}
                    </span>
                  )}
                </Link>
              );
            })}
          </div>
        ))}
      </nav>

      {/* Notifications bell — keep visible in both modes (it's an alert surface). */}
      <div className={clsx('pt-1 pb-2', collapsed ? 'px-2' : 'px-3')}>
        <NotificationsBell />
      </div>

      {/* Machine status — hidden when collapsed (too dense to be useful at 64px wide). */}
      <div data-collapsed-hide className="px-5 py-4 border-t border-border">
        <div className="flex items-center justify-between mb-3">
          <span className="fl-label">Machines</span>
          <span className="font-mono text-body-sm text-ink-label tabular-nums">
            {onlineCount}/{totalCount}
          </span>
        </div>
        {loading && !machines ? (
          <div className="space-y-1.5">
            {[1, 2, 3].map(i => <div key={i} className="fl-skeleton h-3 w-full" />)}
          </div>
        ) : machines && compact ? (
          <FleetStatusSummary machines={machines} />
        ) : machines && machines.length > 0 ? (
          machines.map((machine) => {
            const dotClass = statusDotClass(machine);
            const subLabel =
              machine.subStatus === 'lagging' ? 'lag' :
              machine.subStatus === 'silent' ? 'silent' :
              machine.subStatus === 'down' || machine.status === 'offline' ? 'down' :
              null;
            return (
              <div key={machine.id} className="flex items-center gap-2 mt-1.5 text-body-sm">
                <span className={clsx('fl-dot', dotClass)} aria-label={machine.status} />
                <span className={clsx(
                  machine.status === 'online' ? 'text-ink font-medium' : 'text-ink-muted',
                  'truncate',
                )}>
                  {machine.name}
                </span>
                {subLabel && (
                  <span className="ml-auto text-[10px] font-mono text-status-warn uppercase tracking-wider">{subLabel}</span>
                )}
              </div>
            );
          })
        ) : (
          <div className="text-ink-muted text-body-sm">No machines</div>
        )}
      </div>

      {/* Theme + density toggles */}
      <div className={clsx('border-t border-border-light', collapsed ? 'px-2 py-2' : 'px-5 py-3')}>
        {collapsed ? (
          <div className="flex flex-col gap-1 items-center">
            <button
              onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
              title={theme === 'dark' ? 'Switch to light' : 'Switch to dark'}
              className="w-8 h-8 rounded-btn hover:bg-card-active flex items-center justify-center text-ink-hint hover:text-ink transition-colors"
            >
              {theme === 'dark' ? <SunIcon className="w-3.5 h-3.5" /> : <MoonIcon className="w-3.5 h-3.5" />}
            </button>
            <button
              onClick={() => setDensity(density === 'compact' ? 'comfortable' : 'compact')}
              title={`Density: ${density}`}
              className="w-8 h-8 rounded-btn hover:bg-card-active flex items-center justify-center text-ink-hint hover:text-ink transition-colors font-mono text-[10px]"
            >
              {density === 'compact' ? '≡' : '☰'}
            </button>
          </div>
        ) : (
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="fl-label">Theme</span>
              <div className="tab-group" style={{ padding: 2 }}>
                <button onClick={() => setTheme('light')} className={clsx('tab', theme === 'light' && 'tab-active')} style={{ padding: '3px 8px', fontSize: 10 }}>Light</button>
                <button onClick={() => setTheme('dark')} className={clsx('tab', theme === 'dark' && 'tab-active')} style={{ padding: '3px 8px', fontSize: 10 }}>Dark</button>
              </div>
            </div>
            <div className="flex items-center justify-between">
              <span className="fl-label">Density</span>
              <div className="tab-group" style={{ padding: 2 }}>
                <button onClick={() => setDensity('comfortable')} className={clsx('tab', density === 'comfortable' && 'tab-active')} style={{ padding: '3px 8px', fontSize: 10 }}>Cozy</button>
                <button onClick={() => setDensity('compact')} className={clsx('tab', density === 'compact' && 'tab-active')} style={{ padding: '3px 8px', fontSize: 10 }}>Dense</button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Log out */}
      <div className={clsx('border-t border-border-light', collapsed ? 'px-2 py-2' : 'px-5 py-2')}>
        <button
          onClick={logout}
          title="Log out"
          aria-label="Log out"
          className={clsx(
            'text-body-sm text-ink-hint hover:text-ink hover:bg-card-active rounded-btn transition-colors',
            collapsed ? 'w-full py-1.5 font-mono text-[10px] tracking-wider' : 'w-full text-left px-3 py-1.5',
          )}
        >
          {collapsed ? '↩' : 'Log out'}
        </button>
      </div>

      {/* Version, and the brand's copyright line when it has one */}
      <div data-collapsed-hide title={APP_VERSION} className="px-5 py-2 border-t border-border-light text-[10px] text-ink-hint font-mono">
        {brand.copyright && <div className="mb-0.5 font-sans">{brand.copyright}</div>}
        {APP_VERSION_SHORT}
      </div>
    </aside>
  );
}

function SearchIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className={className}>
      <circle cx="7" cy="7" r="5" />
      <path d="M11 11l3 3" strokeLinecap="round" />
    </svg>
  );
}

function SunIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className={className}>
      <circle cx="8" cy="8" r="3" />
      <path d="M8 1v2M8 13v2M1 8h2M13 8h2M3.5 3.5l1.4 1.4M11.1 11.1l1.4 1.4M3.5 12.5l1.4-1.4M11.1 4.9l1.4-1.4" strokeLinecap="round" />
    </svg>
  );
}

function MoonIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" className={className}>
      <path d="M6.5 1.5a6.5 6.5 0 1 0 8 8 5 5 0 0 1-8-8z" />
    </svg>
  );
}
