import { build } from 'esbuild';
import fs from 'node:fs';

const buildId = Date.now().toString(36);
const version = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
fs.rmSync('dist', { recursive: true, force: true });
fs.mkdirSync('dist/public', { recursive: true });

await Promise.all([
  build({
    entryPoints: ['src/server/index.ts'],
    outfile: 'dist/server.js',
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'external',
    // node:sqlite must stay a runtime import
    external: ['node:sqlite'],
  }),
  build({
    entryPoints: { app: 'src/client/app.ts' },
    outdir: 'dist/public',
    bundle: true,
    format: 'esm',
    target: 'es2022',
    minify: true,
    define: { __VERSION__: JSON.stringify(version) },
  }),
  build({
    entryPoints: { sw: 'src/client/sw.ts' },
    outdir: 'dist/public',
    bundle: true,
    format: 'iife',
    target: 'es2022',
    define: { __BUILD__: JSON.stringify(buildId) },
  }),
]);

fs.cpSync('static', 'dist/public', { recursive: true });
console.log('built', buildId);
