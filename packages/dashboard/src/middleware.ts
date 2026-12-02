import { NextResponse, type NextRequest } from 'next/server';
import { getAuthConfig, type AuthConfig } from '@/lib/auth/config';
import { SESSION_COOKIE, verifySession } from '@/lib/auth/session';
import { checkApiKey } from '@/lib/auth/apiKey';

// Default-deny gate for the whole dashboard. The access matrix:
//
//   /login, /api/auth/login, /api/health, /brand/*, /favicon.ico   open
//   /api/agents/register, /api/agents/metrics      the route checks the agent token
//   /v1/*, /api/mcp                                API key or session, else 401 JSON
//   /api/* (everything else)                       session, else 401 JSON
//   pages                                          session, else 302 to /login?next=…
//
// Writes (anything but GET/HEAD/OPTIONS) made with the session cookie must
// come from this dashboard: an Origin header, when present, has to match the
// Host header or PUBLIC_URL, else 403. API-key requests carry no cookie, so a
// cross-site page cannot ride on them.
//
// Secrets are read from process.env per request. Next 14.2 runs middleware in
// the Edge sandbox, but `next start` and the standalone server.js both expose
// the run-time environment there, and nothing is inlined at build time. That
// was checked by building with marker values set, finding none of them under
// .next/, and starting both servers with different values. So no Node-runtime
// fallback gate is needed.

const PUBLIC_PATHS = new Set(['/login', '/api/auth/login', '/api/health', '/favicon.ico']);
// One path segment under /brand/, so look-alikes such as /brand/..%2fapi stay closed.
const PUBLIC_BRAND = /^\/brand\/[A-Za-z0-9_-]+(\.[A-Za-z0-9]+)?$/;
const AGENT_INGEST = new Set(['/api/agents/register', '/api/agents/metrics']);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function normalize(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
}

function json(status: number, body: unknown): NextResponse {
  return NextResponse.json(body, { status });
}

function originAllowed(req: NextRequest, cfg: AuthConfig): boolean {
  const origin = req.headers.get('origin');
  if (origin === null) return true; // non-browser clients; browsers always send it on cross-site writes
  try {
    const o = new URL(origin);
    const host = req.headers.get('host') ?? req.nextUrl.host;
    if (o.host === host) return true;
    if (cfg.publicUrl && o.origin === new URL(cfg.publicUrl).origin) return true;
  } catch { /* "null" or junk */ }
  return false;
}

// Where to send the browser for /login. PUBLIC_URL when it is set: it is the
// address the operator chose. Otherwise the origin the browser used. Not
// req.nextUrl: self-hosted Next 14 builds it from the listen address
// (http://localhost:3030), which would send a remote browser to its own
// localhost. A relative Location is not an option either: Next 14.2
// middleware rejects it with "Invalid URL". So: the Host header, plus
// X-Forwarded-Proto from a TLS proxy. (Next itself still rewrites a
// 127.0.0.1 host to localhost.)
function loginOrigin(req: NextRequest, cfg: AuthConfig): string {
  if (cfg.publicUrl) return new URL(cfg.publicUrl).origin;
  const host = req.headers.get('host');
  const proto = req.headers.get('x-forwarded-proto')?.split(',')[0].trim() === 'https' ? 'https' : 'http';
  if (host) {
    try { return new URL(`${proto}://${host}`).origin; } catch { /* junk Host header */ }
  }
  return req.nextUrl.origin;
}

const FORBIDDEN_ORIGIN = {
  error: 'Request blocked: its Origin does not match this dashboard. If you reach the dashboard through a reverse proxy, set PUBLIC_URL to the address you open in the browser.',
};

export async function middleware(req: NextRequest): Promise<NextResponse> {
  const path = normalize(req.nextUrl.pathname);
  if (PUBLIC_PATHS.has(path) || PUBLIC_BRAND.test(path) || AGENT_INGEST.has(path)) {
    return NextResponse.next();
  }

  let cfg: AuthConfig;
  try {
    cfg = getAuthConfig();
  } catch {
    // instrumentation.ts stops the server before this can happen; fail closed anyway.
    return path.startsWith('/api/') || path.startsWith('/v1')
      ? json(503, { error: 'The dashboard is missing required settings. Check its log for the list.' })
      : new NextResponse('The dashboard is missing required settings. Check its log for the list.', { status: 503 });
  }

  const hasSession = await verifySession(req.cookies.get(SESSION_COOKIE)?.value, cfg.sessionSecret, Math.floor(Date.now() / 1000));
  const cookieWrite = hasSession && !SAFE_METHODS.has(req.method);

  if (path === '/v1' || path.startsWith('/v1/') || path === '/api/mcp') {
    if (await checkApiKey(req.headers.get('authorization'), cfg.apiKey)) return NextResponse.next();
    if (!hasSession) {
      return json(401, {
        error: {
          message: 'Missing or invalid API key. Send the header "Authorization: Bearer <API_KEY>".',
          type: 'invalid_api_key',
          code: 401,
        },
      });
    }
    if (cookieWrite && !originAllowed(req, cfg)) return json(403, FORBIDDEN_ORIGIN);
    return NextResponse.next();
  }

  if (path.startsWith('/api/')) {
    if (!hasSession) return json(401, { error: 'Not signed in. Sign in at /login, then try again.' });
    if (cookieWrite && !originAllowed(req, cfg)) return json(403, FORBIDDEN_ORIGIN);
    return NextResponse.next();
  }

  if (!hasSession) {
    const login = new URL('/login', loginOrigin(req, cfg));
    login.searchParams.set('next', `${req.nextUrl.pathname}${req.nextUrl.search}`);
    return NextResponse.redirect(login, 302);
  }
  if (cookieWrite && !originAllowed(req, cfg)) return json(403, FORBIDDEN_ORIGIN);
  return NextResponse.next();
}

// Everything except the build's static files. /_next/image is not exempt:
// the image optimizer is off (next.config.mjs) and nothing uses it.
export const config = {
  matcher: ['/((?!_next/static).*)'],
};
