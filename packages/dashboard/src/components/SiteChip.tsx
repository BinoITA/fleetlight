import { siteLabel } from '@/lib/site';

// A machine's or gateway's site tag, shown as given. Renders nothing without one.
export default function SiteChip({ site }: { site?: string | null }) {
  const label = siteLabel(site);
  if (!label) return null;
  return (
    <span className="fl-badge shrink-0 bg-card-alt text-ink-label !normal-case" title={`Site: ${label}`}>
      {label}
    </span>
  );
}
