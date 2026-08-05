/**
 * Project detection. PHASE-1-SENSING.md §1.2.
 *
 * "Prefer reading declared scripts over guessing." That principle is encoded
 * structurally rather than left to discipline: every command on the profile
 * carries an `inferred` flag, so the UI can tell the difference between "your
 * package.json says the test command is `vitest run`" and "there is a pytest
 * dependency so I assumed `pytest`". Only the second kind is worth interrupting
 * the user to confirm, and only once.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  DEFAULT_VENDOR_DIRS,
  type FrameworkHint,
  type Language,
  type PackageManager,
  type ProjectProfile,
} from '../incident/types.js';

export interface DetectOptions {
  /** Injectable for tests. Defaults to the real filesystem. */
  fileSystem?: {
    exists(p: string): boolean;
    readFile(p: string): string | null;
    readDir(p: string): string[];
  };
  /** How deep to look for a nested manifest (monorepo packages/*). */
  maxDepth?: number;
}

const realFs = {
  exists: (p: string) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  },
  readFile: (p: string) => {
    try {
      return fs.readFileSync(p, 'utf8');
    } catch {
      return null;
    }
  },
  readDir: (p: string) => {
    try {
      return fs.readdirSync(p);
    } catch {
      return [];
    }
  },
};

const JS_FRAMEWORK_DEPS: Array<[string, FrameworkHint]> = [
  ['next', 'next'],
  ['vite', 'vite'],
  ['react', 'react'],
  ['vue', 'vue'],
  ['svelte', 'svelte'],
  ['express', 'express'],
];

const PY_FRAMEWORK_DEPS: Array<[RegExp, FrameworkHint]> = [
  [/\bfastapi\b/i, 'fastapi'],
  [/\bflask\b/i, 'flask'],
  [/\bdjango\b/i, 'django'],
];

export function detectProject(root: string, opts: DetectOptions = {}): ProjectProfile {
  const io = opts.fileSystem ?? realFs;
  const maxDepth = opts.maxDepth ?? 2;

  const detectedFiles: string[] = [];
  const languages = new Set<Language>();
  const packageManagers = new Set<PackageManager>();
  const frameworks = new Set<FrameworkHint>();

  let testCommand: string | undefined;
  let devCommand: string | undefined;
  let buildCommand: string | undefined;
  const inferred = { testCommand: false, devCommand: false, buildCommand: false };

  const manifestDirs = findManifestDirs(root, io, maxDepth);

  for (const dir of manifestDirs) {
    // ---- JS / TS ---------------------------------------------------------
    const pkgPath = path.join(dir, 'package.json');
    if (io.exists(pkgPath)) {
      detectedFiles.push(rel(root, pkgPath));
      const pkg = parseJson(io.readFile(pkgPath));
      if (pkg) {
        const deps = {
          ...(pkg.dependencies ?? {}),
          ...(pkg.devDependencies ?? {}),
        } as Record<string, string>;

        languages.add(hasTypeScript(dir, deps, io) ? 'ts' : 'js');

        for (const [dep, hint] of JS_FRAMEWORK_DEPS) {
          if (deps[dep]) frameworks.add(hint);
        }

        const scripts = (pkg.scripts ?? {}) as Record<string, string>;
        const pm = detectPackageManager(dir, pkg, io);
        packageManagers.add(pm);

        if (!testCommand && scripts.test && !isPlaceholderScript(scripts.test)) {
          testCommand = runScript(pm, 'test');
        }
        if (!devCommand) {
          const devScript = ['dev', 'start', 'serve'].find((s) => scripts[s]);
          if (devScript) devCommand = runScript(pm, devScript);
        }
        if (!buildCommand && scripts.build) buildCommand = runScript(pm, 'build');

        // Fall back to a dependency-derived guess, flagged as such.
        if (!testCommand && (deps.vitest || deps.jest)) {
          testCommand = runScript(pm, deps.vitest ? 'vitest run' : 'jest');
          inferred.testCommand = true;
        }
      }
    }

    // ---- Python ----------------------------------------------------------
    const pyproject = path.join(dir, 'pyproject.toml');
    const requirements = path.join(dir, 'requirements.txt');
    const setupPy = path.join(dir, 'setup.py');
    const pyFiles = [pyproject, requirements, setupPy].filter((p) => io.exists(p));

    if (pyFiles.length) {
      languages.add('python');
      for (const p of pyFiles) detectedFiles.push(rel(root, p));

      const blob = pyFiles.map((p) => io.readFile(p) ?? '').join('\n');
      for (const [re, hint] of PY_FRAMEWORK_DEPS) {
        if (re.test(blob)) frameworks.add(hint);
      }

      if (io.exists(pyproject)) {
        const contents = io.readFile(pyproject) ?? '';
        if (/\[tool\.poetry\]/.test(contents)) packageManagers.add('poetry');
        else if (/\[tool\.uv\]/.test(contents) || io.exists(path.join(dir, 'uv.lock'))) {
          packageManagers.add('uv');
        } else packageManagers.add('pip');
      } else {
        packageManagers.add('pip');
      }

      if (!testCommand) {
        const hasPytest = /\bpytest\b/i.test(blob) || io.exists(path.join(dir, 'pytest.ini'));
        testCommand = hasPytest ? 'pytest' : 'python -m unittest';
        inferred.testCommand = true;
      }
      if (!devCommand) {
        if (frameworks.has('fastapi')) {
          devCommand = 'uvicorn main:app --reload';
          inferred.devCommand = true;
        } else if (frameworks.has('flask')) {
          devCommand = 'flask run';
          inferred.devCommand = true;
        } else if (frameworks.has('django')) {
          devCommand = 'python manage.py runserver';
          inferred.devCommand = true;
        }
      }
    }
  }

  if (languages.size === 0) languages.add('unknown');
  if (packageManagers.size === 0) packageManagers.add('unknown');

  const isWebProject =
    frameworks.has('next') ||
    frameworks.has('vite') ||
    frameworks.has('react') ||
    frameworks.has('vue') ||
    frameworks.has('svelte');

  return {
    root,
    languages: [...languages],
    packageManagers: [...packageManagers],
    frameworks: frameworks.size ? [...frameworks] : ['unknown'],
    ...(testCommand ? { testCommand } : {}),
    ...(devCommand ? { devCommand } : {}),
    ...(buildCommand ? { buildCommand } : {}),
    inferred,
    isWebProject,
    vendorDirs: DEFAULT_VENDOR_DIRS,
    detectedFiles,
  };
}

/** Root first, then one level of common monorepo containers. */
function findManifestDirs(
  root: string,
  io: NonNullable<DetectOptions['fileSystem']>,
  maxDepth: number,
): string[] {
  const dirs = [root];
  if (maxDepth <= 1) return dirs;

  for (const container of ['packages', 'apps', 'services', 'src']) {
    const containerPath = path.join(root, container);
    if (!io.exists(containerPath)) continue;
    for (const entry of io.readDir(containerPath)) {
      if (DEFAULT_VENDOR_DIRS.includes(entry) || entry.startsWith('.')) continue;
      const child = path.join(containerPath, entry);
      if (
        io.exists(path.join(child, 'package.json')) ||
        io.exists(path.join(child, 'pyproject.toml'))
      ) {
        dirs.push(child);
      }
      if (dirs.length > 24) return dirs;
    }
  }
  return dirs;
}

function detectPackageManager(
  dir: string,
  pkg: Record<string, any>,
  io: NonNullable<DetectOptions['fileSystem']>,
): PackageManager {
  const declared = typeof pkg.packageManager === 'string' ? pkg.packageManager : '';
  if (declared.startsWith('pnpm')) return 'pnpm';
  if (declared.startsWith('yarn')) return 'yarn';
  if (declared.startsWith('bun')) return 'bun';
  if (declared.startsWith('npm')) return 'npm';

  if (io.exists(path.join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
  if (io.exists(path.join(dir, 'yarn.lock'))) return 'yarn';
  if (io.exists(path.join(dir, 'bun.lockb')) || io.exists(path.join(dir, 'bun.lock'))) return 'bun';
  return 'npm';
}

function hasTypeScript(
  dir: string,
  deps: Record<string, string>,
  io: NonNullable<DetectOptions['fileSystem']>,
): boolean {
  return Boolean(deps.typescript) || io.exists(path.join(dir, 'tsconfig.json'));
}

/** `npm test` vs `pnpm test` vs a raw binary invocation. */
function runScript(pm: PackageManager, script: string): string {
  if (script.includes(' ')) {
    return pm === 'npm' ? `npx ${script}` : `${pm} exec ${script}`;
  }
  if (pm === 'npm') return `npm run ${script}`;
  if (pm === 'yarn') return `yarn ${script}`;
  if (pm === 'bun') return `bun run ${script}`;
  return `pnpm ${script}`;
}

/** `npm init` leaves a test script that only fails on purpose. */
function isPlaceholderScript(script: string): boolean {
  return /no test specified/i.test(script) || /^exit\s+1$/.test(script.trim());
}

function parseJson(text: string | null): Record<string, any> | null {
  if (!text) return null;
  try {
    return JSON.parse(text) as Record<string, any>;
  } catch {
    return null;
  }
}

function rel(root: string, p: string): string {
  return path.relative(root, p).replace(/\\/g, '/') || path.basename(p);
}
