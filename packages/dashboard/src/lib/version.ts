// Build stamp, e.g. "abc1234-20260101T000000Z". NEXT_PUBLIC_APP_VERSION is
// exported by the build environment around `next build`, and
// Next.js inlines it at build time into both client and server bundles — so
// the sidebar (client) and /api/health (server) report the same stamp.
// Local dev has no stamp and shows 'dev'.
export const APP_VERSION =
  process.env.NEXT_PUBLIC_APP_VERSION || process.env.DASHBOARD_VERSION || 'dev';

// Short form for tight UI spots: just the git sha ("abc1234").
export const APP_VERSION_SHORT = APP_VERSION.split('-')[0];
