// Bundles the agent into one file, dist/agent.mjs, for install.sh: Node runs
// it with no node_modules next to it.
//
//   pnpm --filter agent bundle
//
// The bundle is ESM. Some dependencies are CommonJS and require() Node
// built-ins (express, systeminformation); esbuild's ESM output has no
// require, so the banner gives the bundle one through createRequire.
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outfile = path.join(pkg, 'dist', 'agent.mjs');

const result = await build({
  entryPoints: [path.join(pkg, 'src', 'index.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  // install.sh refuses Node older than 20.
  target: 'node20',
  banner: {
    js: [
      '// Fleetlight agent, bundled by packages/agent/scripts/bundle.mjs.',
      "import { createRequire as __fleetlightCreateRequire } from 'node:module';",
      'const require = __fleetlightCreateRequire(import.meta.url);',
    ].join('\n'),
  },
  legalComments: 'none',
  logLevel: 'warning',
  metafile: true,
});

const bytes = Object.values(result.metafile.outputs).reduce((n, o) => n + o.bytes, 0);
console.log(`agent bundle: ${path.relative(process.cwd(), outfile) || outfile} (${(bytes / 1024).toFixed(0)} KB)`);
