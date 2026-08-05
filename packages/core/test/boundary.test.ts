/**
 * Exit gate §5.5 — "CI fails if any file in packages/core imports vscode".
 *
 * There is already an ESLint rule for this (`eslint.config.mjs`). This test
 * exists anyway, and duplicating the check is deliberate: PLAN-00 §2 calls the
 * core/extension boundary "the one architectural rule", and a rule enforced
 * only by a linter is a rule that stops being enforced the first time someone
 * runs the build without the lint step. `npm test` and `npm run lint` both fail
 * on a violation now, independently.
 *
 * The check is a source scan rather than a module-resolution probe because
 * `import 'vscode'` fails to resolve outside the extension host anyway — so a
 * runtime check would pass for the wrong reason.
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CORE_SRC = path.resolve(HERE, '..', 'src');
const EXTENSION_SRC = path.resolve(HERE, '..', '..', 'extension', 'src');

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

/** Matches static imports, type-only imports, re-exports and `require`. */
const VSCODE_REFERENCE =
  /(?:^|\n)\s*(?:import\s[\s\S]*?from\s*['"]vscode['"]|import\s*['"]vscode['"]|export\s[\s\S]*?from\s*['"]vscode['"]|(?:const|let|var)\s[\s\S]*?require\(\s*['"]vscode['"]\s*\)|import\(\s*['"]vscode['"]\s*\))/;

describe('the core/extension boundary', () => {
  const files = walk(CORE_SRC);

  it('finds source files to check', () => {
    expect(files.length, 'no .ts files found under packages/core/src').toBeGreaterThan(5);
  });

  it('has no file in packages/core that imports vscode', () => {
    const offenders: string[] = [];
    for (const file of files) {
      const contents = fs.readFileSync(file, 'utf8');
      if (VSCODE_REFERENCE.test(contents)) {
        offenders.push(path.relative(CORE_SRC, file).replace(/\\/g, '/'));
      }
    }

    expect(
      offenders,
      `packages/core must not import vscode (PLAN-00 §2). Offenders: ${offenders.join(', ')}`,
    ).toEqual([]);
  });

  it('has no file in packages/core that reaches into the extension package', () => {
    const offenders: string[] = [];
    for (const file of files) {
      const contents = fs.readFileSync(file, 'utf8');
      if (/from\s*['"](?:\.\.\/)+extension|@omni\/extension/.test(contents)) {
        offenders.push(path.relative(CORE_SRC, file).replace(/\\/g, '/'));
      }
    }
    expect(offenders, 'core must not depend on the extension').toEqual([]);
  });

  it('detects a violation when one exists', () => {
    // Guards the guard: a regex that matched nothing would pass the test above
    // for the wrong reason, which is the failure mode of every "assert the
    // absence of something" test.
    expect(VSCODE_REFERENCE.test("import * as vscode from 'vscode';")).toBe(true);
    expect(VSCODE_REFERENCE.test("import type { Uri } from 'vscode';")).toBe(true);
    expect(VSCODE_REFERENCE.test("const vscode = require('vscode');")).toBe(true);
    expect(VSCODE_REFERENCE.test("export { Uri } from 'vscode';")).toBe(true);
    expect(VSCODE_REFERENCE.test("import { x } from './vscode-helpers.js';")).toBe(false);
  });

  it('confirms the extension package is the one that owns vscode', () => {
    // The inverse assertion. If nothing in the extension imports vscode either,
    // the boundary test above is vacuous.
    const extensionFiles = walk(EXTENSION_SRC);
    expect(extensionFiles.length).toBeGreaterThan(0);
    const importers = extensionFiles.filter((f) =>
      VSCODE_REFERENCE.test(fs.readFileSync(f, 'utf8')),
    );
    expect(importers.length).toBeGreaterThan(0);
  });
});
