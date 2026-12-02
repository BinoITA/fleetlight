import type { Metadata } from 'next';
import './globals.css';
import ThemeProvider from '@/components/ThemeProvider';
import AppShell from '@/components/AppShell';
import { BrandProvider } from '@/components/BrandProvider';
import { brandStyle, getBrand, publicBrand } from '@/lib/brand';

// The brand is read from brand.json when a request arrives, not at build time.
export const dynamic = 'force-dynamic';

export function generateMetadata(): Metadata {
  const b = getBrand();
  return {
    title: { default: b.name, template: `%s · ${b.name}` },
    description: b.description,
    icons: b.favicon ? '/brand/favicon' : '/brand/default-favicon.svg',
  };
}

// Applies theme/density from localStorage BEFORE first paint. ThemeProvider
// re-applies the same values after hydration; without this pre-paint pass,
// dark-mode users get a white flash on every load. Keys must match
// ThemeProvider's THEME_KEY/DENSITY_KEY.
const themeInitScript = `
try {
  var t = localStorage.getItem('fleetlight:theme');
  var d = localStorage.getItem('fleetlight:density');
  document.documentElement.setAttribute('data-theme', t === 'dark' ? 'dark' : 'light');
  document.documentElement.setAttribute('data-density', d === 'compact' ? 'compact' : 'comfortable');
} catch (e) {}
`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const brand = getBrand();
  return (
    // suppressHydrationWarning: the pre-paint theme script legitimately sets
    // data-theme/data-density before React hydrates — not a mismatch bug.
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
        {/* Only validated hex colours reach brandStyle. */}
        <style id="brand-style" dangerouslySetInnerHTML={{ __html: brandStyle(brand) }} />
      </head>
      <body>
        <BrandProvider brand={publicBrand(brand)}>
          <ThemeProvider>
            <AppShell>{children}</AppShell>
          </ThemeProvider>
        </BrandProvider>
      </body>
    </html>
  );
}
