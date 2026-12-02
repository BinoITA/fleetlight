import { SiteTagSchema } from '@fleetlight/shared';

// Server-side parsing of a site tag sent to the LiteLLM gateway routes. Kept
// apart from lib/site.ts so client pages don't bundle the zod schemas.

/**
 * A site from an API body. `site` is undefined when absent (leave as is), ''
 * to clear, else the trimmed tag; ok is false for anything that isn't a tag.
 */
export function parseSiteInput(raw: unknown): { ok: true; site: string | undefined } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, site: undefined };
  if (typeof raw !== 'string') return { ok: false };
  if (!raw.trim()) return { ok: true, site: '' };
  const parsed = SiteTagSchema.safeParse(raw);
  return parsed.success ? { ok: true, site: parsed.data } : { ok: false };
}
