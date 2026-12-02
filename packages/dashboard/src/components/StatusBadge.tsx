import clsx from 'clsx';

type StatusKind = 'online' | 'offline' | 'running' | 'available' | 'loading' | 'stopped' | 'discovered'
  | 'lagging' | 'silent' | 'down';

interface StatusBadgeProps {
  status: StatusKind;
}

export default function StatusBadge({ status }: StatusBadgeProps) {
  // Fleetlight UI: silence is default. Only errors/warnings get color.
  const config: Record<string, { dot: string; text: string; textColor: string }> = {
    online: { dot: 'fl-dot-service', text: 'online', textColor: 'text-ink' },
    running: { dot: 'fl-dot-active', text: 'running', textColor: 'text-ink' },
    offline: { dot: 'fl-dot-err', text: 'offline', textColor: 'text-status-err' },
    stopped: { dot: 'fl-dot-err', text: 'stopped', textColor: 'text-status-err' },
    loading: { dot: 'fl-dot-warn', text: 'loading', textColor: 'text-status-warn' },
    available: { dot: 'fl-dot-ok', text: 'available', textColor: 'text-ink-hint' },
    discovered: { dot: 'fl-dot-ok', text: 'on disk', textColor: 'text-ink-muted' },
    lagging: { dot: 'fl-dot-warn', text: 'lagging', textColor: 'text-status-warn' },
    silent: { dot: 'fl-dot-warn', text: 'agent silent', textColor: 'text-status-warn' },
    down: { dot: 'fl-dot-err', text: 'down', textColor: 'text-status-err' },
  };

  const c = config[status] || config.available;

  return (
    <span className="inline-flex items-center gap-1.5 text-body-sm">
      <span className={clsx('fl-dot', c.dot)} />
      <span className={clsx('font-medium', c.textColor)}>{c.text}</span>
    </span>
  );
}
