import Link from 'next/link';

// One consistent empty-state pattern instead of the ad-hoc "No X." strings
// that varied per page: a quiet headline, an optional hint that tells the
// reader what would make content appear, and an optional link to the fix
// (docs page, another view). Deliberately understated — empty is a normal
// state on a fleet dashboard, not an error.
export default function EmptyState({ title, hint, actionHref, actionLabel, compact = false }: {
  title: string;
  hint?: string;
  actionHref?: string;
  actionLabel?: string;
  compact?: boolean;
}) {
  return (
    <div className={compact ? 'px-4 py-4 text-center' : 'px-6 py-10 text-center'}>
      <div className="text-ink-hint text-body-sm">{title}</div>
      {hint && <div className="text-ink-muted text-[11px] mt-1">{hint}</div>}
      {actionHref && actionLabel && (
        <Link href={actionHref} className="inline-block mt-2 text-[11px] text-status-info hover:underline">
          {actionLabel} →
        </Link>
      )}
    </div>
  );
}
