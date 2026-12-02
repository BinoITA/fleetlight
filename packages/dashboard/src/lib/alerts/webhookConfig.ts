// The alert webhook URL is a bearer secret (anyone holding a Slack incoming
// webhook URL can post to the channel). The API never returns it: GET shows a
// hint, and writes accept https URLs only, so alert text never crosses the
// network in clear text.

/** "https://hooks.slack.com/…WXYZ": the origin and the last 4 characters. */
export function webhookHint(url: string | null | undefined): string | null {
  if (!url) return null;
  const tail = url.slice(-4);
  try {
    return `${new URL(url).origin}/…${tail}`;
  } catch {
    return `…${tail}`;
  }
}

export type WebhookParse = { ok: true; value: string | null } | { ok: false; error: string };

/** Validates a webhook URL from a PATCH body. Empty or null clears it. */
export function parseWebhookUrl(raw: unknown): WebhookParse {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: 'Webhook URL must be a string that starts with https://.' };
  const v = raw.trim();
  if (!v) return { ok: true, value: null };
  try {
    const u = new URL(v);
    if (u.protocol === 'https:' && u.hostname) return { ok: true, value: v };
  } catch { /* fall through */ }
  return { ok: false, error: 'Webhook URL must start with https://. Paste the full URL from your Slack or Discord webhook settings.' };
}
