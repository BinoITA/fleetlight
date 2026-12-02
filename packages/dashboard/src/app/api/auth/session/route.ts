import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

// "Am I signed in?" The middleware answers 401 before this runs when there is
// no valid session, so reaching the handler means yes.
//
// The browser calls it same-origin, where the SameSite=Strict cookie is always
// sent. That covers two cases a Strict cookie leaves open: a link from Slack
// (a cross-site navigation arrives without the cookie, so it lands on /login
// although the session is fine), and a tab left open after the session expired.
export async function GET() {
  return NextResponse.json({ signedIn: true }, { headers: { 'Cache-Control': 'no-store' } });
}
