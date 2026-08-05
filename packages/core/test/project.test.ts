/**
 * Project detection. PHASE-1-SENSING.md §1.2.
 *
 * The behaviour worth defending here is the `inferred` flag. §1.2 says "prefer
 * reading declared scripts over guessing. When ambiguous, ask once and persist
 * the answer" — which only works if the code can tell the two apart. A profile
 * that reports a guessed test command as if it were declared will produce a
 * prompt the user has to answer for a question that was never ambiguous, or
 * worse, silently run the wrong command.
 *
 * The virtual filesystem is used for the shape tests; the real fixtures are
 * used for the end-to-end ones, so the detector is also checked against two
 * projects it did not have in mind.
 */

import { describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectProject, type DetectOptions } from '../src/project/detect.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.resolve(HERE, '..', '..', '..', 'fixtures');

function vfs(files: Record<string, string>): NonNullable<DetectOptions['fileSystem']> {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const map = new Map(Object.entries(files).map(([k, v]) => [norm(k), v]));

  // Directories exist implicitly, the way they do on a real filesystem. Without
  // this the double reports `/repo/packages` as missing and the monorepo walk
  // never descends — a property of the double, not of the detector.
  const dirs = new Set<string>();
  for (const key of map.keys()) {
    const parts = key.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }

  return {
    exists: (p) => map.has(norm(p)) || dirs.has(norm(p)),
    readFile: (p) => map.get(norm(p)) ?? null,
    readDir: (p) => {
      const prefix = `${norm(p)}/`;
      const names = new Set<string>();
      for (const key of map.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length).split('/')[0];
        if (rest) names.add(rest);
      }
      return [...names];
    },
  };
}

describe('detectProject()', () => {
  it('reads a declared test script rather than guessing', () => {
    const profile = detectProject('/p', {
      fileSystem: vfs({
        '/p/package.json': JSON.stringify({
          scripts: { test: 'vitest run', dev: 'vite', build: 'vite build' },
          devDependencies: { vitest: '^2', vite: '^6', typescript: '^5' },
        }),
      }),
    });

    expect(profile.testCommand).toBe('npm run test');
    expect(profile.devCommand).toBe('npm run dev');
    expect(profile.buildCommand).toBe('npm run build');
    expect(profile.inferred.testCommand).toBe(false);
  });

  it('flags a guessed test command as inferred', () => {
    const profile = detectProject('/p', {
      fileSystem: vfs({
        '/p/package.json': JSON.stringify({ devDependencies: { vitest: '^2' } }),
      }),
    });

    expect(profile.testCommand).toBeTruthy();
    expect(profile.inferred.testCommand).toBe(true);
  });

  it('ignores the placeholder test script npm init writes', () => {
    const profile = detectProject('/p', {
      fileSystem: vfs({
        '/p/package.json': JSON.stringify({
          scripts: { test: 'echo "Error: no test specified" && exit 1' },
        }),
      }),
    });
    // Running this on purpose would produce an incident every time.
    expect(profile.testCommand).toBeUndefined();
  });

  it('picks the package manager from the lockfile', () => {
    const withLock = (lock: string) =>
      detectProject('/p', {
        fileSystem: vfs({
          '/p/package.json': JSON.stringify({ scripts: { test: 'jest' } }),
          [`/p/${lock}`]: '',
        }),
      });

    expect(withLock('pnpm-lock.yaml').packageManagers).toContain('pnpm');
    expect(withLock('yarn.lock').packageManagers).toContain('yarn');
    expect(withLock('bun.lockb').packageManagers).toContain('bun');
  });

  it('prefers the declared packageManager field over the lockfile', () => {
    const profile = detectProject('/p', {
      fileSystem: vfs({
        '/p/package.json': JSON.stringify({
          packageManager: 'pnpm@9.0.0',
          scripts: { test: 'vitest run' },
        }),
        '/p/yarn.lock': '',
      }),
    });
    expect(profile.packageManagers).toContain('pnpm');
    expect(profile.testCommand).toBe('pnpm test');
  });

  it('detects TypeScript from a tsconfig even without the dependency', () => {
    const profile = detectProject('/p', {
      fileSystem: vfs({ '/p/package.json': '{}', '/p/tsconfig.json': '{}' }),
    });
    expect(profile.languages).toContain('ts');
  });

  it('detects a python project and its framework', () => {
    const profile = detectProject('/p', {
      fileSystem: vfs({
        '/p/pyproject.toml': '[project]\nname = "svc"\ndependencies = ["fastapi", "pytest"]\n',
      }),
    });
    expect(profile.languages).toContain('python');
    expect(profile.frameworks).toContain('fastapi');
    expect(profile.testCommand).toBe('pytest');
    expect(profile.inferred.testCommand).toBe(true);
    expect(profile.devCommand).toMatch(/uvicorn/);
  });

  it('handles a project that is both JS and Python', () => {
    const profile = detectProject('/p', {
      fileSystem: vfs({
        '/p/package.json': JSON.stringify({ scripts: { test: 'vitest run' } }),
        '/p/pyproject.toml': '[project]\ndependencies = ["flask"]\n',
      }),
    });
    expect(profile.languages).toEqual(expect.arrayContaining(['js', 'python']));
    // The declared JS command wins over the inferred Python one.
    expect(profile.testCommand).toBe('npm run test');
    expect(profile.inferred.testCommand).toBe(false);
  });

  it('finds manifests one level down in a monorepo', () => {
    const profile = detectProject('/repo', {
      fileSystem: vfs({
        '/repo/packages/web/package.json': JSON.stringify({
          dependencies: { next: '^15' },
          scripts: { test: 'vitest run' },
        }),
        '/repo/packages/api/pyproject.toml': '[project]\ndependencies = ["django"]\n',
      }),
    });
    expect(profile.frameworks).toEqual(expect.arrayContaining(['next', 'django']));
  });

  it('survives a malformed package.json', () => {
    const profile = detectProject('/p', {
      fileSystem: vfs({ '/p/package.json': '{ not json at all' }),
    });
    // A broken manifest is a normal state for a project mid-edit; the detector
    // must degrade, not throw, or activation dies with it.
    expect(profile.languages.length).toBeGreaterThan(0);
  });

  it('returns an unknown profile for an empty directory', () => {
    const profile = detectProject('/p', { fileSystem: vfs({}) });
    expect(profile.languages).toEqual(['unknown']);
    expect(profile.testCommand).toBeUndefined();
  });
});

describe('detectProject() against the real fixtures', () => {
  it('reads the React fixture', () => {
    const profile = detectProject(path.join(FIXTURES, 'vite-react-broken'));
    expect(profile.languages).toContain('ts');
    expect(profile.frameworks).toEqual(expect.arrayContaining(['react', 'vite']));
    expect(profile.isWebProject).toBe(true);
    expect(profile.testCommand).toBe('npm run test');
    expect(profile.inferred.testCommand).toBe(false);
  });

  it('reads the FastAPI fixture', () => {
    const profile = detectProject(path.join(FIXTURES, 'fastapi-broken'));
    expect(profile.languages).toContain('python');
    expect(profile.frameworks).toContain('fastapi');
    expect(profile.isWebProject).toBe(false);
    expect(profile.testCommand).toBe('pytest');
  });
});
