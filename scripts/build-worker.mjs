import { build } from 'esbuild';
import { readFile, rm } from 'node:fs/promises';

// The dashboard HTML shell is embedded in the worker bundle and removed from dist/,
// so the static asset layer cannot serve it at / for everyone. The worker serves it
// only at the secret gate path (or at / with a valid session cookie).
const html = await readFile('dist/index.html', 'utf8');

await build({
  entryPoints: ['src/worker/index.ts'],
  outfile: 'site/worker.js',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  sourcemap: false,
  minify: false,
  define: { __INDEX_HTML__: JSON.stringify(html) },
  logLevel: 'info',
});

await rm('dist/index.html', { force: true });
