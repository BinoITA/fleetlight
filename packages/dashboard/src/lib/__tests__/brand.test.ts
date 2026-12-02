import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getBrand, resetBrandCache, hexToRgbTriplet, brandStyle, DEFAULT_BRAND } from '../brand';
import { GET as brandAsset } from '../../app/brand/[asset]/route';

let dir: string;
const saved = { BRAND_CONFIG: process.env.BRAND_CONFIG, DB_PATH: process.env.DB_PATH };

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'brand-'));
  process.env.BRAND_CONFIG = path.join(dir, 'brand.json');
  resetBrandCache();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  resetBrandCache();
  vi.restoreAllMocks();
});

const writeBrand = (obj: unknown) => writeFileSync(path.join(dir, 'brand.json'), typeof obj === 'string' ? obj : JSON.stringify(obj));
const call = (asset: string) => brandAsset(new Request(`http://x/brand/${asset}`), { params: { asset } });

describe('getBrand', () => {
  it('returns defaults when file missing', () => {
    expect(getBrand()).toEqual({
      name: 'Fleetlight',
      shortName: 'F',
      tagline: 'Control center',
      description: 'Monitor the AI model servers on your machines',
      accent: '#2563eb',
      accentLight: '#3b82f6',
      slack: { username: 'Fleetlight', prefix: '[fleetlight]' },
      mcpName: 'fleetlight',
    });
  });

  it('merges partial file', () => {
    writeBrand({ name: 'Acme Fleet', accent: '#ff0000', slack: { prefix: '[acme]' }, copyright: null });
    const b = getBrand();
    expect(b.name).toBe('Acme Fleet');
    expect(b.accent).toBe('#ff0000');
    expect(b.accentLight).toBe(DEFAULT_BRAND.accentLight);
    expect(b.slack).toEqual({ username: 'Fleetlight', prefix: '[acme]' });
    expect(b.copyright).toBeUndefined();
  });

  it('falls back and warns once on invalid JSON', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeBrand('{ not json');
    expect(getBrand()).toEqual(DEFAULT_BRAND);
    expect(getBrand()).toEqual(DEFAULT_BRAND);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('falls back and warns once on a value that fails validation', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeBrand({ name: 'Acme', accent: 'red' });
    expect(getBrand()).toEqual(DEFAULT_BRAND);
    getBrand();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('reads <dir of DB_PATH>/brand.json when BRAND_CONFIG is unset', () => {
    delete process.env.BRAND_CONFIG;
    process.env.DB_PATH = path.join(dir, 'data.db');
    writeBrand({ name: 'From Db Dir' });
    expect(getBrand().name).toBe('From Db Dir');
  });

  it('resolves a relative logo path against the brand.json directory', () => {
    writeBrand({ logo: 'logo.svg' });
    expect(getBrand().logo).toBe(path.join(dir, 'logo.svg'));
  });
});

describe('accent', () => {
  it('accent hex converts to "R G B"', () => {
    expect(hexToRgbTriplet('#2563eb')).toBe('37 99 235');
    expect(hexToRgbTriplet('#FFF')).toBe('255 255 255');
  });

  it('brandStyle sets both variables for light and dark', () => {
    const css = brandStyle({ ...DEFAULT_BRAND, accent: '#ff0000', accentLight: '#00ff00' });
    expect(css).toContain('--brand-accent:255 0 0');
    expect(css).toContain('--brand-accent-light:0 255 0');
    expect(css).toContain("[data-theme='dark']");
  });
});

describe('brand asset route', () => {
  it('rejects names other than logo|favicon', async () => {
    writeBrand({ logo: 'logo.svg' });
    writeFileSync(path.join(dir, 'logo.svg'), '<svg/>');
    for (const name of ['brand.json', '..%2fbrand.json', '../brand.json', 'LOGO', 'logo.svg', '']) {
      expect((await call(name)).status).toBe(404);
    }
  });

  it('returns 404 when the asset is not configured', async () => {
    expect((await call('logo')).status).toBe(404);
    expect((await call('favicon')).status).toBe(404);
  });

  it('serves a configured file with the type from its extension', async () => {
    writeBrand({ logo: 'logo.svg', favicon: 'icon.png' });
    writeFileSync(path.join(dir, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    writeFileSync(path.join(dir, 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const logo = await call('logo');
    expect(logo.status).toBe(200);
    expect(logo.headers.get('content-type')).toBe('image/svg+xml');
    expect(logo.headers.get('x-content-type-options')).toBe('nosniff');
    const icon = await call('favicon');
    expect(icon.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await icon.arrayBuffer())).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  it('refuses other extensions, missing files and files over 1 MB', async () => {
    writeBrand({ logo: 'notes.txt', favicon: 'big.png' });
    writeFileSync(path.join(dir, 'notes.txt'), 'hello');
    writeFileSync(path.join(dir, 'big.png'), Buffer.alloc(1024 * 1024 + 1));
    expect((await call('logo')).status).toBe(404);
    expect((await call('favicon')).status).toBe(404);
    writeBrand({ logo: 'gone.png' });
    resetBrandCache();
    expect((await call('logo')).status).toBe(404);
  });
});
