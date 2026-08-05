import * as esbuild from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';

const watch = process.argv.includes('--watch');

/**
 * `node-sqlite3-wasm` cannot be bundled: it reads its `.wasm` payload off disk
 * at load time, relative to its own file. So it is copied into
 * `dist/node_modules/`, where Node's ordinary resolution finds it when
 * `dist/extension.js` requires it — and, crucially, where `vsce package
 * --no-dependencies` will include it, since it lives under `dist/`.
 *
 * The alternative is dropping `--no-dependencies` and shipping the whole
 * hoisted workspace `node_modules`, which with npm workspaces is not even in
 * `packages/extension/` to be found.
 */
function vendorSqlite() {
  const require = createRequire(import.meta.url);
  const entry = require.resolve('node-sqlite3-wasm');
  const from = path.dirname(path.dirname(entry));
  const to = path.join('dist', 'node_modules', 'node-sqlite3-wasm');

  fs.rmSync(to, { recursive: true, force: true });
  fs.mkdirSync(path.join(to, 'dist'), { recursive: true });

  for (const rel of [
    'package.json',
    'LICENSE',
    path.join('dist', 'node-sqlite3-wasm.js'),
    path.join('dist', 'node-sqlite3-wasm.wasm'),
  ]) {
    const src = path.join(from, rel);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(to, rel));
  }

  const wasm = path.join(to, 'dist', 'node-sqlite3-wasm.wasm');
  if (!fs.existsSync(wasm)) {
    throw new Error('node-sqlite3-wasm.wasm was not vendored — the extension would fail to open its store');
  }
  console.log(`[omni] vendored node-sqlite3-wasm (${(fs.statSync(wasm).size / 1024).toFixed(0)} KB wasm)`);
}

/** @type {import('esbuild').BuildOptions} */
const options = {
  entryPoints: ['src/extension.ts'],
  bundle: true,
  outfile: 'dist/extension.js',
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  sourcemap: true,
  minify: !watch,
  // `vscode` is provided by the host. `node-sqlite3-wasm` ships a .wasm binary
  // alongside its JS and must stay resolvable on disk, so it is packaged into
  // the .vsix rather than bundled.
  external: ['vscode', 'node-sqlite3-wasm'],
  logLevel: 'info',
};

vendorSqlite();

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  console.log('[omni] watching…');
} else {
  await esbuild.build(options);
  console.log('[omni] built dist/extension.js');
}
