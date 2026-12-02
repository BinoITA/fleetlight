import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));

// Clickjacking and sniffing protection for every response. A full script CSP
// would need a nonce for the inline theme script in app/layout.tsx, so the
// CSP here only forbids framing.
const securityHeaders = [
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'same-origin' },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  // A self-contained server (.next/standalone) for the installer and Docker.
  output: 'standalone',
  poweredByHeader: false,
  // The app uses no next/image, so turn the optimizer off: /_next/image would
  // otherwise fetch and resize images on request, for anyone who asks.
  images: { unoptimized: true },
  experimental: {
    serverComponentsExternalPackages: ['better-sqlite3'],
    // Runs src/instrumentation.ts at start-up: it refuses to start without secrets.
    instrumentationHook: true,
    // pnpm keeps dependencies in the workspace root's node_modules/.pnpm, so
    // trace from the root. The build lands in .next/standalone/packages/dashboard/,
    // where scripts/standalone-postbuild.mjs adds the production entry, server.mjs.
    outputFileTracingRoot: path.join(here, '../..'),
  },
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};

export default nextConfig;
