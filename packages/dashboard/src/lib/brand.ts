import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

// White-label settings, read at run time from a brand.json. Nothing here is
// inlined at build time: one build can be re-branded by changing the file and
// restarting. Server-side only (it reads the file system); client components
// get the result through BrandProvider.

export type Brand = {
  name: string;
  shortName: string;
  tagline: string;
  description: string;
  /** Absolute path of the logo file on the server (a URL, "/brand/logo", once it reaches the browser). */
  logo?: string;
  /** Same for the favicon. */
  favicon?: string;
  /** "#rrggbb" or "#rgb" */
  accent: string;
  accentLight: string;
  slack: { username: string; prefix: string; iconUrl?: string };
  mcpName: string;
  copyright?: string;
};

export const DEFAULT_BRAND: Brand = {
  name: 'Fleetlight',
  shortName: 'F',
  tagline: 'Control center',
  description: 'Monitor the AI model servers on your machines',
  accent: '#2563eb',
  accentLight: '#3b82f6',
  slack: { username: 'Fleetlight', prefix: '[fleetlight]' },
  mcpName: 'fleetlight',
};

const text = (max: number) => z.string().trim().min(1).max(max);
const hex = z.string().regex(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/, 'expected a hex colour such as #2563eb');

// null counts as "not set" (stripNulls), so a file may say "copyright": null.
const FileSchema = z.object({
  name: text(60),
  shortName: text(8),
  tagline: text(60),
  description: text(300),
  logo: text(1024),
  favicon: text(1024),
  accent: hex,
  accentLight: hex,
  slack: z.object({
    username: text(80),
    prefix: text(40),
    iconUrl: z.string().url().max(2048).refine(u => /^https?:\/\//i.test(u), 'expected an http(s) URL'),
  }).partial(),
  // Becomes the prefix of the MCP tool names, so keep it to a safe alphabet.
  mcpName: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, 'letters, digits, "-" and "_" only'),
  copyright: text(200),
}).partial().passthrough();

function stripNulls(v: unknown): unknown {
  if (Array.isArray(v) || v === null || typeof v !== 'object') return v;
  return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, stripNulls(x)]));
}

let cached: Brand | null = null;
let cachedDir = '';

export function resetBrandCache(): void {
  cached = null;
}

/** Where brand.json lives: BRAND_CONFIG, else next to the database file. */
export function brandConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.BRAND_CONFIG?.trim()) return path.resolve(env.BRAND_CONFIG.trim());
  return path.join(path.dirname(path.resolve(env.DB_PATH || 'fleetlight.db')), 'brand.json');
}

function load(): Brand {
  const file = brandConfigPath();
  cachedDir = path.dirname(file);
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`[brand] cannot read ${file}: ${(err as Error).message}. Using the default brand.`);
    return DEFAULT_BRAND;
  }
  let parsed: z.SafeParseReturnType<unknown, z.infer<typeof FileSchema>>;
  try {
    parsed = FileSchema.safeParse(stripNulls(JSON.parse(raw)));
  } catch (err) {
    console.warn(`[brand] ${file} is not valid JSON (${(err as Error).message}). Using the default brand.`);
    return DEFAULT_BRAND;
  }
  if (!parsed.success) {
    const why = parsed.error.issues.map(i => `${i.path.join('.') || 'file'}: ${i.message}`).join('; ');
    console.warn(`[brand] ${file} is not valid (${why}). Using the default brand.`);
    return DEFAULT_BRAND;
  }
  const f = parsed.data;
  const abs = (p?: string) => (p ? path.resolve(cachedDir, p) : undefined);
  const brand: Brand = {
    name: f.name ?? DEFAULT_BRAND.name,
    shortName: f.shortName ?? DEFAULT_BRAND.shortName,
    tagline: f.tagline ?? DEFAULT_BRAND.tagline,
    description: f.description ?? DEFAULT_BRAND.description,
    accent: f.accent ?? DEFAULT_BRAND.accent,
    accentLight: f.accentLight ?? DEFAULT_BRAND.accentLight,
    slack: {
      username: f.slack?.username ?? DEFAULT_BRAND.slack.username,
      prefix: f.slack?.prefix ?? DEFAULT_BRAND.slack.prefix,
      ...(f.slack?.iconUrl ? { iconUrl: f.slack.iconUrl } : {}),
    },
    mcpName: f.mcpName ?? DEFAULT_BRAND.mcpName,
  };
  const logo = abs(f.logo);
  const favicon = abs(f.favicon);
  if (logo) brand.logo = logo;
  if (favicon) brand.favicon = favicon;
  if (f.copyright) brand.copyright = f.copyright;
  return brand;
}

/** The brand: defaults, overlaid with brand.json. Read once per process. */
export function getBrand(): Brand {
  if (!cached) cached = load();
  return cached;
}

/** What the browser may see: asset paths become the URLs the asset route serves. */
export function publicBrand(b: Brand = getBrand()): Brand {
  const { logo, favicon, ...rest } = b;
  return { ...rest, ...(logo ? { logo: '/brand/logo' } : {}), ...(favicon ? { favicon: '/brand/favicon' } : {}) };
}

/** "#2563eb" -> "37 99 235", the form Tailwind's rgb(var(--x) / <alpha-value>) needs. */
export function hexToRgbTriplet(hexColour: string): string {
  let h = hexColour.replace(/^#/, '');
  if (h.length === 3) h = h.replace(/./g, c => c + c);
  const n = Number.parseInt(h, 16);
  return `${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255}`;
}

/** CSS for the layout's <style>. Only validated hex values reach it. */
export function brandStyle(b: Brand): string {
  const vars = `--brand-accent:${hexToRgbTriplet(b.accent)};--brand-accent-light:${hexToRgbTriplet(b.accentLight)};`;
  return `:root{${vars}}[data-theme='dark']{${vars}}`;
}

// ---- assets served at /brand/logo and /brand/favicon ----

export const BRAND_ASSET_NAMES = ['logo', 'favicon'] as const;
export const MAX_ASSET_BYTES = 1024 * 1024;

const CONTENT_TYPES: Record<string, string> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

export type BrandAsset = { body: Buffer; contentType: string };

/** The configured file for "logo" or "favicon", or null: not configured, not a listed type, missing, or over 1 MB. */
export function readBrandAsset(name: string): BrandAsset | null {
  if (name !== 'logo' && name !== 'favicon') return null;
  const file = getBrand()[name];
  if (!file) return null;
  const contentType = CONTENT_TYPES[path.extname(file).toLowerCase()];
  if (!contentType) return null;
  try {
    const st = statSync(file);
    if (!st.isFile() || st.size > MAX_ASSET_BYTES) return null;
    const body = readFileSync(file);
    return body.length > MAX_ASSET_BYTES ? null : { body, contentType };
  } catch {
    return null;
  }
}

/** Response for a brand asset. The CSP keeps an SVG with script from running if opened directly. */
export function brandAssetResponse(asset: BrandAsset | null): Response {
  if (!asset) return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
  return new Response(new Uint8Array(asset.body), {
    status: 200,
    headers: {
      'Content-Type': asset.contentType,
      'Content-Length': String(asset.body.length),
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    },
  });
}
