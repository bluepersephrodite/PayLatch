/**
 * Bundle the browser app for static hosting (GitHub Pages).
 *
 * The whole PayLatch engine is bundled client-side. `platform: 'browser'` makes
 * esbuild resolve the "browser" export condition, which is how @solana/kit
 * serves its browser build.
 */
import { build } from 'esbuild';
import { cp, mkdir, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, 'public');

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

const result = await build({
  entryPoints: [join(here, 'src', 'app.ts')],
  outfile: join(outDir, 'app.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  sourcemap: true,
  metafile: true,
  // GitHub Pages serves static files only; there is no process at runtime.
  define: { 'process.env.NODE_ENV': '"production"' },
  legalComments: 'none',
});

await cp(join(here, 'index.html'), join(outDir, 'index.html'));
// Tell GitHub Pages not to run the output through Jekyll.
await cp(join(here, 'index.html'), join(outDir, '404.html'));

const { size } = await stat(join(outDir, 'app.js'));
console.log(`bundled -> apps/web/public/app.js  (${(size / 1024).toFixed(0)} KB minified)`);
if (result.warnings.length > 0) {
  for (const warning of result.warnings) console.warn('warning:', warning.text);
}
