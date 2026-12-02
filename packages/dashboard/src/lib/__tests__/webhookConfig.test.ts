import { describe, it, expect } from 'vitest';
import { parseWebhookUrl, webhookHint } from '../alerts/webhookConfig';

describe('webhook secret hygiene', () => {
  it('GET shows only a hint: the origin and the last 4 characters', () => {
    const url = 'https://hooks.slack.com/services/T000/B000/abcdefghijklmnopqrstWXYZ';
    const hint = webhookHint(url)!;
    expect(hint).toBe('https://hooks.slack.com/…WXYZ');
    expect(hint).not.toContain('abcdefghijklmnopqrst');
    expect(webhookHint(null)).toBeNull();
    expect(webhookHint('')).toBeNull();
    // Not a URL: still never echoed back.
    expect(webhookHint('garbage-secret-value')).toBe('…alue');
  });

  it('PATCH accepts https URLs only, and empty to clear', () => {
    expect(parseWebhookUrl('https://hooks.slack.com/services/x')).toEqual({ ok: true, value: 'https://hooks.slack.com/services/x' });
    expect(parseWebhookUrl('  https://198.51.100.20/hook  ')).toEqual({ ok: true, value: 'https://198.51.100.20/hook' });
    expect(parseWebhookUrl('')).toEqual({ ok: true, value: null });
    expect(parseWebhookUrl(null)).toEqual({ ok: true, value: null });
    for (const bad of ['http://hooks.slack.com/services/x', 'ftp://198.51.100.20/x', 'hooks.slack.com/x', 'https://', 42]) {
      const r = parseWebhookUrl(bad);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/https:\/\//);
    }
  });
});
