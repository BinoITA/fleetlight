'use client';

import { useAlerts } from './AlertsContext';
import clsx from 'clsx';

// Sidebar bell. Shows count of currently-active alerts; click toggles the panel.
export default function NotificationsBell() {
  const { active, setOpen } = useAlerts();
  const count = active.length;
  const hasCritical = active.some(a => a.severity === 'critical');

  return (
    <button
      type="button"
      onClick={() => setOpen(true)}
      className="relative flex items-center gap-2 px-3 py-2 rounded-btn w-full text-left hover:bg-card-active transition-colors"
      title={count === 0 ? 'No active alerts' : `${count} active alert${count === 1 ? '' : 's'}`}
    >
      <span className={clsx(
        'inline-flex items-center justify-center w-4 h-4 text-[12px]',
        count > 0 ? (hasCritical ? 'text-status-err' : 'text-status-warn') : 'text-ink-hint',
      )}>
        ⚐
      </span>
      <span className={clsx('text-body-sm', count > 0 ? 'text-ink font-medium' : 'text-ink-hint')}>
        Alerts
      </span>
      {count > 0 && (
        <span className={clsx(
          'ml-auto inline-flex items-center justify-center min-w-5 h-5 px-1.5 text-[10px] font-mono font-semibold rounded-full',
          hasCritical ? 'bg-status-err text-card' : 'bg-status-warn text-card',
        )}>
          {count}
        </span>
      )}
    </button>
  );
}
