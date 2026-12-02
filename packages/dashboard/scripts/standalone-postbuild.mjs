// After `next build`: complete .next/standalone/packages/dashboard so it runs
// as is. Next copies the server code and traced node_modules, but not the
// front server (server.mjs, bodyCaps.mjs) or the static assets. Next's own
// server.js would serve without the body caps, so it becomes a shim that
// loads server.mjs: whichever file is started, the caps apply.
import { cpSync, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(pkg, '.next', 'standalone', 'packages', 'dashboard');
if (!existsSync(path.join(out, 'server.js'))) {
  console.error(`standalone-postbuild: ${out} is missing; run next build with output: 'standalone' first.`);
  process.exit(1);
}
for (const f of ['server.mjs', 'bodyCaps.mjs']) cpSync(path.join(pkg, f), path.join(out, f));
writeFileSync(path.join(out, 'server.js'), [
  '// Written by scripts/standalone-postbuild.mjs in place of the server.js that',
  '// next build generates, which would serve without the body caps. The',
  '// production entry is server.mjs (HOST, PORT); this file just loads it.',
  "import('./server.mjs').catch(err => { console.error(err); process.exit(1); });",
  '',
].join('\n'));
cpSync(path.join(pkg, '.next', 'static'), path.join(out, '.next', 'static'), { recursive: true });
if (existsSync(path.join(pkg, 'public'))) cpSync(path.join(pkg, 'public'), path.join(out, 'public'), { recursive: true });
console.log(`standalone-postbuild: front server and static assets copied to ${path.relative(process.cwd(), out) || out}`);
