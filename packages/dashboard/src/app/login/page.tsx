import type { Metadata } from 'next';
import LoginForm from './LoginForm';

export const metadata: Metadata = { title: 'Sign in' }; // the layout's template adds the brand name

// Rendered per request, not at build time: DEMO_MODE is a run-time setting.
export const dynamic = 'force-dynamic';

// Only a same-site path may follow a sign-in. "//host", "/\host" and "/<tab>/host"
// (browsers strip tabs and newlines) all reach another site, so they are dropped.
function safeNext(raw: string | string[] | undefined): string {
  const v = Array.isArray(raw) ? raw[0] : raw;
  if (!v || !v.startsWith('/') || v.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(v)) return '/';
  return v;
}

export default function LoginPage({ searchParams }: { searchParams: { next?: string | string[] } }) {
  const demoMode = process.env.DEMO_MODE === '1' || process.env.DEMO_MODE?.toLowerCase() === 'true';
  return (
    <main className="min-h-screen bg-page flex items-center justify-center px-4">
      <LoginForm next={safeNext(searchParams.next)} demoMode={demoMode} />
    </main>
  );
}
