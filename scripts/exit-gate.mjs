#!/usr/bin/env node
/**
 * The Phase 1 exit gate, as one command.
 *
 * PHASE-1-SENSING.md §5 lists seven criteria that must all be true before
 * Phase 2 starts. Six of them are mechanical and are checked here. The seventh
 * — "manual soak: use the extension on a real project for one full working
 * day, false positive rate < 1 per hour" — cannot be automated by definition,
 * so this script reports it as outstanding rather than quietly passing it. A
 * gate that marks a human judgement as green because nobody wrote a check for
 * it is worse than no gate.
 *
 *   npm run gate
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const results = [];

function check(id, title, fn) {
  let status = 'fail';
  let detail = '';
  try {
    const out = fn();
    status = out.status;
    detail = out.detail;
  } catch (err) {
    detail = String(err?.message ?? err);
  }
  results.push({ id, title, status, detail });
}

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    timeout: 600_000,
    env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
    ...opts,
  });
}

// --- §5.1  .vsix installs cleanly on a fresh profile -------------------------

check('5.1', '.vsix builds and is installable', () => {
  const vsix = fs
    .readdirSync(path.join(ROOT, 'packages', 'extension'))
    .find((f) => f.endsWith('.vsix'));

  if (!vsix) {
    return { status: 'fail', detail: 'no .vsix found — run: npm run package' };
  }

  const size = fs.statSync(path.join(ROOT, 'packages', 'extension', vsix)).size;
  // A .vsix that bundled node_modules by accident is ~100x this.
  if (size > 12 * 1024 * 1024) {
    return { status: 'fail', detail: `${vsix} is ${(size / 1e6).toFixed(1)} MB — too large` };
  }

  return {
    status: 'manual',
    detail:
      `${vsix} (${(size / 1024).toFixed(0)} KB) built. Installing on a fresh profile on ` +
      'Windows and one Unix-like OS is a human step: code --profile omni-test --install-extension <vsix>',
  };
});

// --- §5.2  the sixteen seeded bugs ------------------------------------------
// --- §5.3  parsers vs >=5 recorded samples each ------------------------------
// --- §5.4  redaction leak scan ----------------------------------------------
// --- §5.5  core/vscode boundary ---------------------------------------------
// --- §5.6  debounce ----------------------------------------------------------
//
// All five are vitest suites; run them once and read the per-file results.

const vitest = run('npx', ['vitest', 'run', '--reporter=json', '--outputFile=.gate-results.json']);
let suites = new Map();
try {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, '.gate-results.json'), 'utf8'));
  for (const file of raw.testResults ?? []) {
    const name = path.basename(file.name ?? file.testFilePath ?? '');
    const failed = (file.assertionResults ?? []).filter((a) => a.status === 'failed').length;
    const passed = (file.assertionResults ?? []).filter((a) => a.status === 'passed').length;
    suites.set(name, { failed, passed });
  }
  fs.rmSync(path.join(ROOT, '.gate-results.json'), { force: true });
} catch {
  suites = new Map();
}

function suiteCheck(file, label) {
  return () => {
    const result = suites.get(file);
    if (!result) {
      return {
        status: 'fail',
        detail: `${file} did not run${vitest.status === 0 ? '' : ' (vitest exited non-zero)'}`,
      };
    }
    if (result.failed > 0) {
      return { status: 'fail', detail: `${result.failed} failing in ${file}` };
    }
    return { status: 'pass', detail: `${result.passed} assertions in ${label}` };
  };
}

check('5.2', '16 seeded bugs: one incident each, >=12/16 located, no fingerprint collisions',
  suiteCheck('fixtures.test.ts', 'fixtures.test.ts'));

check('5.3', 'every parser against >=5 recorded real-world samples',
  suiteCheck('parsers.test.ts', 'parsers.test.ts'));

check('5.4', '10 planted secrets, zero leaks into the SQLite file',
  suiteCheck('redaction.test.ts', 'redaction.test.ts'));

check('5.5', 'no file in packages/core imports vscode',
  suiteCheck('boundary.test.ts', 'boundary.test.ts'));

check('5.6', 'typing and fixing a syntax error within 2s produces zero incidents',
  suiteCheck('debounce.test.ts', 'debounce.test.ts'));

// The boundary rule is load-bearing enough to be checked twice, by two
// mechanisms, exactly as PHASE-1 §5.5 asks ("CI fails if...").
check('5.5-lint', 'the eslint boundary rule is wired up and passing', () => {
  const lint = run('npx', ['eslint', 'packages', 'scripts', 'eslint.config.mjs']);
  if (lint.status !== 0) {
    return { status: 'fail', detail: (lint.stdout || lint.stderr || '').trim().slice(0, 400) };
  }
  const config = fs.readFileSync(path.join(ROOT, 'eslint.config.mjs'), 'utf8');
  if (!/no-restricted-imports/.test(config) || !/'vscode'/.test(config)) {
    return { status: 'fail', detail: 'eslint.config.mjs no longer bans vscode inside core' };
  }
  return { status: 'pass', detail: 'lint clean, no-restricted-imports rule present' };
});

// --- Recordings must be current ---------------------------------------------

check('recordings', 'fixture recordings match what the reproductions produce now', () => {
  const result = run('node', ['scripts/record-fixtures.mjs', '--check']);
  if (result.status === 0) return { status: 'pass', detail: 'all 16 recordings current' };
  return {
    status: 'warn',
    detail:
      'recordings differ from a live run — re-record with `npm run record:fixtures` and ' +
      'review the diff before committing',
  };
});

// --- §5.7  manual soak -------------------------------------------------------

check('5.7', 'one working day of real use, <1 false positive per hour', () => ({
  status: 'manual',
  detail:
    'Not automatable. Install the .vsix, work normally for a day, and log every false ' +
    'positive and every miss. The Omni output channel records each skip and its reason, ' +
    'which is where the log comes from.',
}));

// --- report ------------------------------------------------------------------

const ICON = { pass: ' PASS ', fail: ' FAIL ', warn: ' WARN ', manual: 'MANUAL' };

console.log('\nPhase 1 exit gate — PHASE-1-SENSING.md §5\n');
for (const r of results) {
  console.log(`[${ICON[r.status]}] §${r.id}  ${r.title}`);
  if (r.detail) console.log(`          ${r.detail}`);
}

const failed = results.filter((r) => r.status === 'fail');
const manual = results.filter((r) => r.status === 'manual');
const warned = results.filter((r) => r.status === 'warn');

console.log('');
console.log(
  `${results.length - failed.length - manual.length - warned.length} passed, ` +
    `${warned.length} warned, ${failed.length} failed, ${manual.length} awaiting a human.`,
);

if (failed.length) {
  console.log('\nGate is RED. Do not start Phase 2.');
  process.exit(1);
}
if (manual.length) {
  console.log(
    '\nEvery automated check is green. The gate is not fully closed until the ' +
      'manual steps above are done — see PLAN-00 §5: "do not start phase N+1 until ' +
      "phase N's gate is green\".",
  );
}
process.exit(0);
