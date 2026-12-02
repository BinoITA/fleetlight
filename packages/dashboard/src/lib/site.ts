import type { Site } from '@fleetlight/shared';

import { byText } from './machineOrder';

// A site is a free-text tag, e.g. "lab" or "cloud". A machine's comes from its
// agent (MACHINE_SITE); a LiteLLM gateway's is set when it is registered. The
// UI shows the tag as given and groups by it; no value has a special meaning.

/** The tag to show: trimmed, or null when there is none. */
export const siteLabel = (site?: Site | null): string | null => site?.trim() || null;

export interface SiteSection<T> {
  /** The site tag; 'No site' for untagged items; null when there is only one section. */
  label: string | null;
  items: T[];
}

/**
 * Items grouped by site tag: untagged first, then tags A–Z. Order within a
 * section is kept, so sort before grouping. A fleet with a single site (or
 * none) gets one section with no label, so the UI shows no heading.
 */
export function groupBySite<T>(items: T[], siteOf: (item: T) => Site | null | undefined): SiteSection<T>[] {
  const bySite = new Map<string, T[]>();
  for (const item of items) {
    const key = siteLabel(siteOf(item)) ?? '';
    const list = bySite.get(key);
    if (list) list.push(item);
    else bySite.set(key, [item]);
  }
  const keys = [...bySite.keys()].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : byText(a, b)));
  if (keys.length === 1) return [{ label: null, items: bySite.get(keys[0])! }];
  return keys.map(k => ({ label: k || 'No site', items: bySite.get(k)! }));
}
