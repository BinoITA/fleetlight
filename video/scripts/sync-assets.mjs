// Copies the README screenshots into public/screens/, so the video always uses
// the same screenshots as the README (docs/screenshots stays the only copy in git).
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const from = path.resolve(here, '../../docs/screenshots');
const to = path.resolve(here, '../public/screens');
const names = ['overview', 'overview-large', 'machine', 'incidents', 'analytics'];

mkdirSync(to, { recursive: true });
for (const name of names) {
  const src = path.join(from, `${name}.png`);
  if (!existsSync(src)) {
    console.error(`sync: missing ${path.relative(process.cwd(), src)}`);
    process.exit(1);
  }
  copyFileSync(src, path.join(to, `${name}.png`));
}
console.log(`sync: ${names.length} screenshots copied to public/screens/`);
