#!/usr/bin/env node
/**
 * Generates the parser sample corpus for exit gate §5.3 ("every parser against
 * >=5 recorded real-world error samples each").
 *
 * Same principle as `record-fixtures.mjs`: the samples are produced by really
 * breaking something and really running the tool, never hand-written. A
 * hand-written stack trace is written by someone who knows what the parser
 * accepts, so it tests the parser against its own assumptions and passes by
 * construction.
 *
 * Writes packages/core/test/samples/<parser>/NN-name.txt. The expectations
 * alongside them in expected.json are maintained by hand — those *are* the
 * assertions, and they should be reviewed by a human when a sample changes.
 *
 *   node scripts/record-samples.mjs
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SAMPLES = path.join(ROOT, 'packages', 'core', 'test', 'samples');
const SCRATCH = path.join(os.tmpdir(), 'omni-samples');

fs.rmSync(SCRATCH, { recursive: true, force: true });
fs.mkdirSync(SCRATCH, { recursive: true });

function write(rel, contents) {
  const file = path.join(SCRATCH, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, 'utf8');
  return file;
}

function run(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, {
    cwd: opts.cwd ?? SCRATCH,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    timeout: 120_000,
    env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
  });
  return `${result.stdout ?? ''}${result.stderr ?? ''}`;
}

function save(parser, name, output) {
  if (!output.trim()) {
    console.error(`  !! ${parser}/${name}: no output`);
    return false;
  }
  const dir = path.join(SAMPLES, parser);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.txt`), output, 'utf8');
  console.log(`  rec ${parser}/${name}  (${output.split('\n').length} lines)`);
  return true;
}

// ---------------------------------------------------------------------------
// node — V8 stacks
// ---------------------------------------------------------------------------

write(
  'node/lib/order.js',
  `'use strict';
function total(order) {
  return order.lines.reduce((sum, line) => sum + line.amount, 0);
}
module.exports = { total };
`,
);
write(
  'node/type-error.js',
  `const { total } = require('./lib/order');
function main() {
  return total({ id: 1 });
}
main();
`,
);
save('node', '01-type-error-cjs', run('node', ['node/type-error.js']));

write('node/pkg/package.json', '{ "name": "pkg", "type": "module" }');
write(
  'node/pkg/missing-module.mjs',
  `import { helper } from './does-not-exist.js';
helper();
`,
);
save('node', '02-module-not-found-esm', run('node', ['node/pkg/missing-module.mjs']));

write(
  'node/syntax-error.js',
  `function broken( {
  return 1;
}
broken();
`,
);
save('node', '03-syntax-error', run('node', ['node/syntax-error.js']));

write(
  'node/unhandled-rejection.mjs',
  `async function load() {
  const res = await fetch('http://127.0.0.1:1/never');
  return res.json();
}
await load();
`,
);
save('node', '04-unhandled-rejection-fetch', run('node', ['node/unhandled-rejection.mjs']));

write(
  'node/async-reference-error.mjs',
  `async function inner() {
  return missingGlobal.value;
}
async function outer() {
  return inner();
}
await outer();
`,
);
save('node', '05-reference-error-async', run('node', ['node/async-reference-error.mjs']));

write(
  'node/cause-chain.mjs',
  `import { readFileSync } from 'node:fs';
function loadConfig() {
  try {
    return JSON.parse(readFileSync('./nope.json', 'utf8'));
  } catch (err) {
    throw new Error('could not load configuration', { cause: err });
  }
}
loadConfig();
`,
);
save('node', '06-error-cause-chain', run('node', ['node/cause-chain.mjs']));

// ---------------------------------------------------------------------------
// python — CPython tracebacks
// ---------------------------------------------------------------------------

const PY = pythonInterpreter();

write(
  'python/store.py',
  `def lookup(records, key):
    return records[key]


def summarise(records):
    return lookup(records, "total") + 1
`,
);
write(
  'python/key_error.py',
  `from store import summarise

summarise({"subtotal": 10})
`,
);
save('python', '01-key-error', run(PY, ['python/key_error.py']));

write(
  'python/chained.py',
  `def parse(value):
    return int(value)


def handle(value):
    try:
        return parse(value)
    except ValueError:
        raise RuntimeError("could not handle request payload")


handle("twelve")
`,
);
save('python', '02-chained-exception', run(PY, ['python/chained.py']));

write(
  'python/syntax_error.py',
  `def broken(:
    return 1
`,
);
save('python', '03-syntax-error', run(PY, ['python/syntax_error.py']));

write('python/import_error.py', 'import definitely_not_installed\n');
save('python', '04-module-not-found', run(PY, ['python/import_error.py']));

write(
  'python/attribute_error.py',
  `class Session:
    def __init__(self):
        self.user = None


def display(session):
    return session.user.name.upper()


display(Session())
`,
);
save('python', '05-attribute-error-caret', run(PY, ['python/attribute_error.py']));

write(
  'python/direct_cause.py',
  `class ConfigError(Exception):
    pass


def read():
    raise KeyError("DATABASE_URL")


def boot():
    try:
        read()
    except KeyError as exc:
        raise ConfigError("missing configuration") from exc


boot()
`,
);
save('python', '06-direct-cause-chain', run(PY, ['python/direct_cause.py']));

// ---------------------------------------------------------------------------
// tsc — TypeScript diagnostics.
//
// Uses the repo's own compiler rather than `npx tsc`: a scratch directory has
// no local typescript, so npx prints its "this is not the tsc command you are
// looking for" banner and never runs a compile at all.
// ---------------------------------------------------------------------------

const TSC = path.join(
  ROOT,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'tsc.cmd' : 'tsc',
);

write(
  'ts/tsconfig.json',
  JSON.stringify(
    { compilerOptions: { strict: true, noEmit: true, target: 'ES2022', skipLibCheck: true } },
    null,
    2,
  ),
);
write(
  'ts/src/user.ts',
  `export interface User {
  id: number;
  name: string;
}

export function greet(user: User): string {
  return 'hello ' + user.nickname;
}

export const count: number = 'three';

greet({ id: 1 });
`,
);
save('tsc', '01-pretty-multiple-errors', run(TSC, ['-p', 'ts'], { cwd: SCRATCH }));
save(
  'tsc',
  '02-paren-form',
  run(TSC, ['-p', 'ts', '--pretty', 'false'], { cwd: SCRATCH }),
);

write('ts-empty/tsconfig.json', JSON.stringify({ include: ['src'] }, null, 2));
save(
  'tsc',
  '03-no-inputs-found',
  run(TSC, ['-p', 'ts-empty', '--pretty', 'false'], { cwd: SCRATCH }),
);

write(
  'ts/src/missing-import.ts',
  `import { nothing } from './nowhere';
export const value = nothing;
`,
);
save(
  'tsc',
  '04-cannot-find-module',
  run(TSC, ['ts/src/missing-import.ts', '--noEmit', '--pretty', 'false'], {
    cwd: SCRATCH,
  }),
);

write(
  'ts/src/generics.ts',
  `export function first<T>(items: T[]): T {
  return items[0];
}

const n: number = first(['a', 'b']);
export default n;
`,
);
save(
  'tsc',
  '05-type-mismatch',
  run(
    TSC,
    ['ts/src/generics.ts', '--noEmit', '--strict', '--pretty', 'false'],
    { cwd: SCRATCH },
  ),
);

// ---------------------------------------------------------------------------
// vite — run the fixture's own vite against scratch roots, so the samples come
// from the same real toolchain the product targets.
// ---------------------------------------------------------------------------

const VITE_BIN = path.join(
  ROOT,
  'fixtures',
  'vite-react-broken',
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'vite.cmd' : 'vite',
);

if (fs.existsSync(VITE_BIN)) {
  const viteRoot = (name, files) => {
    for (const [rel, contents] of Object.entries(files)) write(`vite/${name}/${rel}`, contents);
    return path.join(SCRATCH, 'vite', name);
  };

  const unresolved = viteRoot('unresolved-import', {
    'index.html': '<!doctype html><script type="module" src="/main.js"></script>',
    'main.js': "import { missing } from './does-not-exist.js';\nconsole.log(missing);\n",
  });
  save('vite', '01-unresolved-import', run(VITE_BIN, ['build', unresolved]));

  const badSyntax = viteRoot('syntax-error', {
    'index.html': '<!doctype html><script type="module" src="/main.js"></script>',
    'main.js': 'export const value = {\nconsole.log(value)\n',
  });
  save('vite', '02-esbuild-syntax-error', run(VITE_BIN, ['build', badSyntax]));

  const badCss = viteRoot('css-error', {
    'index.html': '<!doctype html><script type="module" src="/main.js"></script>',
    'main.js': "import './styles.css';\n",
    // A dangling brace is only an esbuild *warning* and the build still
    // succeeds; an unresolvable @import is a genuine build failure.
    'styles.css': "@import './not-a-real-stylesheet.css';\n.panel { color: red; }\n",
  });
  save('vite', '03-css-parse-error', run(VITE_BIN, ['build', badCss]));

  const badConfig = viteRoot('bad-config', {
    'index.html': '<!doctype html><script type="module" src="/main.js"></script>',
    'main.js': 'console.log(1)\n',
    'vite.config.js': "import missing from 'not-a-real-plugin';\nexport default { plugins: [missing()] };\n",
  });
  save('vite', '04-config-load-failure', run(VITE_BIN, ['build', badConfig]));

  const missingEntry = viteRoot('missing-entry', {
    'index.html': '<!doctype html><script type="module" src="/src/entry.js"></script>',
  });
  save('vite', '05-missing-entry', run(VITE_BIN, ['build', missingEntry]));
} else {
  console.error('  !! vite samples skipped: install fixtures/vite-react-broken first');
}

// ---------------------------------------------------------------------------
// generic — the fallback parser, including one sample it must *refuse*
// ---------------------------------------------------------------------------

write('generic/package.json', JSON.stringify({ name: 'scratch', version: '1.0.0' }, null, 2));
save(
  'generic',
  '01-npm-missing-script',
  run('npm', ['run', 'definitely-not-a-script'], { cwd: path.join(SCRATCH, 'generic') }),
);
save(
  'generic',
  '02-npm-ci-without-lockfile',
  run('npm', ['ci'], { cwd: path.join(SCRATCH, 'generic') }),
);
save(
  'generic',
  '03-pip-no-such-package',
  run(PY, ['-m', 'pip', 'install', 'omni-definitely-not-a-real-package-9f2a']),
);
save(
  'generic',
  '04-node-heap-exhaustion',
  run('node', [
    '--max-old-space-size=8',
    '-e',
    '"const a=[];for(;;){a.push(Buffer.alloc(1024*1024))}"',
  ]),
);
save(
  'generic',
  '05-git-unknown-pathspec',
  (() => {
    // In a scratch repo, not the real one — a sample generator has no business
    // running checkout against the working tree someone is using.
    const repo = path.join(SCRATCH, 'gitrepo');
    fs.mkdirSync(repo, { recursive: true });
    run('git', ['init', '-q'], { cwd: repo });
    return run('git', ['checkout', 'omni-no-such-branch'], { cwd: repo });
  })(),
);

// The refusal case. A successful run must not become an incident, and the
// fallback parser is the one most likely to get this wrong (§5.7).
write('generic/passing.py', 'def test_ok():\n    assert 1 + 1 == 2\n');
save(
  'generic',
  '06-benign-successful-run',
  run(PY, ['-m', 'pytest', 'generic/passing.py', '-q']) ||
    run('node', ['-e', '"console.log(\'Build succeeded: 0 errors, 2 warnings\')"']),
);

// ---------------------------------------------------------------------------
// pytest / vitest — the fixture recordings already are real, generated samples
// of exactly these two formats, so they are reused rather than duplicated.
// ---------------------------------------------------------------------------

copyFixtureRecordings('fastapi-broken', 'pytest');
copyFixtureRecordings('vite-react-broken', 'vitest');

console.log('\nSample corpus written to packages/core/test/samples/');
console.log('Review packages/core/test/samples/*/expected.json after any change.');

function copyFixtureRecordings(project, parser) {
  const dir = path.join(ROOT, 'fixtures', project, 'recorded');
  if (!fs.existsSync(dir)) {
    console.error(`  !! ${parser} samples skipped: record ${project} fixtures first`);
    return;
  }
  const out = path.join(SAMPLES, parser);
  fs.mkdirSync(out, { recursive: true });
  let n = 0;
  for (const file of fs.readdirSync(dir).sort()) {
    if (!file.endsWith('.txt')) continue;
    n++;
    const name = `${String(n).padStart(2, '0')}-${file.replace(/^[a-z]+-\d+-/, '').replace(/\.txt$/, '')}`;
    fs.copyFileSync(path.join(dir, file), path.join(out, `${name}.txt`));
    console.log(`  cp  ${parser}/${name}`);
  }
}

function pythonInterpreter() {
  for (const candidate of ['python', 'python3', 'py']) {
    const probe = spawnSync(candidate, ['--version'], {
      encoding: 'utf8',
      shell: process.platform === 'win32',
    });
    if (probe.status === 0) return candidate;
  }
  console.error('no python interpreter found; python samples will be skipped');
  return 'python';
}
