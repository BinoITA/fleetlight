import { NextRequest, NextResponse } from 'next/server';
import { getAuthConfig } from '@/lib/auth/config';
import { verifyPassword } from '@/lib/auth/password';
import { loginLimiter } from '@/lib/auth/rateLimit';
import { SESSION_COOKIE, SESSION_TTL_SECONDS, signSession } from '@/lib/auth/session';
import { LOGIN_MAX_BYTES, readJsonBody } from '@/lib/readJsonBody';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// The app router does not expose the socket address. Without a proxy in
// front this header is absent and every client shares the "unknown" bucket,
// which the global cap covers anyway.
function clientKey(req: NextRequest): string {
  return req.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'unknown';
}

function isHttps(req: NextRequest): boolean {
  return req.headers.get('x-forwarded-proto')?.split(',')[0].trim() === 'https' || req.nextUrl.protocol === 'https:';
}

export async function POST(req: NextRequest) {
  if (!loginLimiter.allow(clientKey(req))) {
    return NextResponse.json(
      { error: 'Too many sign-in attempts. Wait a minute, then try again.' },
      { status: 429, headers: { 'Retry-After': '60' } },
    );
  }

  // Capped at 1 MB: nobody is signed in yet.
  const read = await readJsonBody(req, LOGIN_MAX_BYTES);
  if (!read.ok) return read.response;
  const body = read.value as { password?: unknown } | null;
  const password = typeof body?.password === 'string' ? body.password : '';
  const cfg = getAuthConfig();
  if (!password || !(await verifyPassword(password, cfg.adminPasswordHash))) {
    return NextResponse.json({ error: 'Wrong password. Try again.' }, { status: 401 });
  }

  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  const res = NextResponse.json({ ok: true });
  res.cookies.set({
    name: SESSION_COOKIE,
    value: await signSession(exp, cfg.sessionSecret),
    httpOnly: true,
    sameSite: 'strict',
    secure: isHttps(req),
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  });
  return res;
}
