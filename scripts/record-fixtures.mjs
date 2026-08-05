#!/usr/bin/env node
/**
 * Records the real output of every seeded fixture bug.
 *
 * The exit gate (PHASE-1-SENSING.md §5.2) has to run the same 16 bugs on every
 * commit, and running eight vitest processes and eight pytest processes in CI
 * is both slow and a way to make the gate flaky for reasons unrelated to the
 * thing being gated. So the bugs are executed *here*, deliberately, and their
 * verbatim output is committed alongside the ground truth.
 *
 * The recordings are generated, never hand-written — a hand-written "realistic"
 * stack trace would quietly encode whatever the parser already handles, and the
 * gate would then be testing the parser against itself.
 *
 *   node scripts/record-fixtures.mjs            # record everything
 *   node scripts/record-fixtures.mjs react-03   # record one bug
 *   node scripts/record-fixtures.mjs --check    # fail if recordings are stale
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = path.join(ROOT, 'fixtures');

const args = process.argv.slice(2);
const checkOnly = args.includes('--check');
const filters = args.filter((a) => !a.startsWith('--'));

function projects() {
  if (!fs.existsSync(FIXTURES)) return [];
  return fs
    .readdirSync(FIXTURES, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(FIXTURES, e.name, 'bugs')))
    .map((e) => path.join(FIXTURES, e.name));
}

function loadBugs(projectDir) {
  const bugsDir = path.join(projectDir, 'bugs');
  return fs
    .readdirSync(bugsDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(bugsDir, f), 'utf8')))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * A fixture's `python` means "this project's python". Recording against
 * whatever interpreter happens to be on PATH would pick up the wrong pytest
 * version, or none at all, and produce recordings that do not match what the
 * fixture's own venv produces.
 */
function resolveInterpreter(cmd, projectDir) {
  if (cmd !== 'python' && cmd !== 'python3') return cmd;
  const candidates = [
    path.join(projectDir, '.venv', 'Scripts', 'python.exe'),
    path.join(projectDir, '.venv', 'bin', 'python'),
  ];
  return candidates.find((c) => fs.existsSync(c)) ?? cmd;
}

/**
 * Erase everything that legitimately differs between two runs of the same
 * unchanged bug. Without this, `--check` reports every recording as stale on
 * every run and the signal is worthless — which is the same failure as a test
 * that always fails.
 *
 * What is *not* normalized matters as much: file paths, line numbers, messages
 * and stack frames all stay, because a change in any of those means the bug or
 * the toolchain really did move and a human should look.
 */
function normalize(s) {
  return (
    s
      .replace(/\r\n/g, '\n')
      // Durations, in every unit the runners print.
      .replace(/\d+(?:\.\d+)?\s?(ms|s)\b/g, 'DURATION')
      // Wall-clock stamps in vitest's summary and vite's dev-server log lines.
      .replace(/\d{1,2}:\d{2}:\d{2}(?:\s?[AP]M)?/g, 'TIME')
      // Content hashes in built asset names.
      .replace(/-[A-Za-z0-9_-]{8}\.(js|css|html)\b/g, '-HASH.$1')
      // Byte sizes that shift with a dependency bump.
      .replace(/\b\d+(?:\.\d+)?\s?kB\b/g, 'SIZE')
      // Process ids in node warnings.
      .replace(/\(node:\d+\)/g, '(node:PID)')
      // Object identities. pytest prints local variables, so every traceback
      // through a class instance carries a fresh heap address.
      .replace(/0x[0-9a-fA-F]+/g, 'ADDR')
      // `datetime.datetime(2026, 8, 5, 20, 13, ...)` in the same local-variable
      // dump — a wall clock reading, not a property of the bug.
      .replace(/datetime\.datetime\([^)]*\)/g, 'DATETIME')
      // Tool versions: a dependency bump is a reason to re-review, but not a
      // reason to call the *bug* stale, and CI pins a different patch release
      // than a developer's machine.
      .replace(/\bv?\d+\.\d+\.\d+(?:-[\w.]+)?\b/g, 'VERSION')
      .trimEnd()
  );
}

let recorded = 0;
let stale = 0;
let failed = 0;

for (const projectDir of projects()) {
  for (const bug of loadBugs(projectDir)) {
    if (filters.length && !filters.some((f) => bug.id.includes(f))) continue;

    const cwd = path.resolve(projectDir, bug.repro.cwd ?? '.');
    const [rawCmd, ...cmdArgs] = bug.repro.command.split(' ');
    const cmd = resolveInterpreter(rawCmd, projectDir);

    const result = spawnSync(cmd, cmdArgs, {
      cwd,
      encoding: 'utf8',
      shell: process.platform === 'win32',
      timeout: 180_000,
      // NO_COLOR keeps the recordings diffable. CI is deliberately *not* set:
      // vitest suppresses its unhandled-error report under CI, and that report
      // is the only signal one of the seeded bugs produces.
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
    });

    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;

    if (bug.repro.expectNonZeroExit && result.status === 0) {
      console.error(`  !! ${bug.id}: expected a non-zero exit, got 0 — the bug is not reproducing`);
      failed++;
      continue;
    }
    if (!output.trim()) {
      console.error(`  !! ${bug.id}: produced no output`);
      failed++;
      continue;
    }

    const target = path.join(projectDir, bug.recorded);
    fs.mkdirSync(path.dirname(target), { recursive: true });

    const existing = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;

    if (checkOnly) {
      if (existing === null) {
        console.error(`  !! ${bug.id}: no recording at ${bug.recorded}`);
        stale++;
      } else {
        const before = normalize(existing).split('\n');
        const after = normalize(output).split('\n');
        const at = before.findIndex((line, i) => line !== after[i]);

        if (at >= 0 || before.length !== after.length) {
          console.error(`  !! ${bug.id}: recording is stale at line ${at + 1}`);
          console.error(`       was: ${JSON.stringify(before[at] ?? '(end of file)')}`);
          console.error(`       now: ${JSON.stringify(after[at] ?? '(end of file)')}`);
          stale++;
        } else {
          console.log(`  ok ${bug.id}`);
        }
      }
      continue;
    }

    fs.writeFileSync(target, output, 'utf8');
    recorded++;
    const firstError =
      output
        .split(/\r?\n/)
        .find((l) => /Error|assert|FAIL|error/i.test(l))
        ?.trim()
        .slice(0, 100) ?? '';
    console.log(`  rec ${bug.id}  exit=${result.status}  ${firstError}`);
  }
}

if (checkOnly) {
  console.log(stale === 0 ? '\nAll recordings current.' : `\n${stale} stale recording(s).`);
  process.exit(stale === 0 && failed === 0 ? 0 : 1);
}

console.log(`\nRecorded ${recorded} fixture bug(s).${failed ? ` ${failed} failed.` : ''}`);
process.exit(failed === 0 ? 0 : 1);
