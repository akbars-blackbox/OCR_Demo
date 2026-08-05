/**
 * Path handling shared by every parser.
 *
 * Two jobs, both required by PHASE-1-SENSING.md §1.7: frames must be
 * project-relative, and each must be flagged `isProjectOwned`. Getting the
 * second one wrong is worse than getting it slow — a node_modules frame chosen
 * as `primaryLocation` sends Phase 3 to read library source instead of yours.
 */

import * as path from 'node:path';
import { DEFAULT_VENDOR_DIRS } from './incident/types.js';

/** Normalize separators so Windows and POSIX frames compare and hash alike. */
export function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

/** Strip file:// and file:///C:/ URL forms that V8 and Vite both emit. */
export function stripFileUrl(p: string): string {
  let out = p.trim();
  if (out.startsWith('file://')) {
    out = out.slice('file://'.length);
    // file:///C:/x -> /C:/x -> C:/x
    if (/^\/[A-Za-z]:/.test(out)) out = out.slice(1);
    try {
      out = decodeURIComponent(out);
    } catch {
      /* leave as-is if it isn't valid percent-encoding */
    }
  }
  return out;
}

/** Drop the `?t=1699` / `?import` cache-busting suffixes Vite appends. */
export function stripQuery(p: string): string {
  const q = p.indexOf('?');
  return q === -1 ? p : p.slice(0, q);
}

export function normalizeFilePath(raw: string): string {
  return toPosix(stripQuery(stripFileUrl(raw)));
}

/**
 * Make `file` relative to `root` when it is inside it. Files outside the
 * workspace are returned normalized but absolute — they are real information
 * (a crash inside a globally-installed tool) and inventing a relative path for
 * them would be a lie.
 */
export function relativizePath(file: string, root: string | undefined): string {
  const f = normalizeFilePath(file);
  if (!root) return f;
  const r = toPosix(path.resolve(root)).replace(/\/+$/, '');
  if (!r) return f;

  const cmp = process.platform === 'win32' ? (s: string) => s.toLowerCase() : (s: string) => s;
  if (cmp(f).startsWith(cmp(r) + '/')) return f.slice(r.length + 1);
  if (cmp(f) === cmp(r)) return '.';
  return f;
}

const STDLIB_MARKERS = [
  '/lib/python3',
  '/lib/python2',
  '/usr/lib/python',
  'lib/site-packages/',
  '<frozen ',
  '<string>',
  '<stdin>',
  'node:internal/',
  'internal/modules/',
  'internal/process/',
];

/**
 * A frame is project-owned unless it lives in a vendor directory, the language
 * stdlib, or a bundler-generated chunk. Absolute paths that escaped the
 * workspace are not project-owned either.
 */
export function isProjectOwnedPath(
  file: string,
  opts: { vendorDirs?: string[]; root?: string } = {},
): boolean {
  const f = toPosix(file);
  if (!f) return false;

  const lower = f.toLowerCase();
  for (const marker of STDLIB_MARKERS) {
    if (lower.includes(marker.toLowerCase())) return false;
  }
  // node:fs, node:http — synthetic module ids, never files on disk.
  if (/^node:/.test(f) || /^internal\//.test(f)) return false;

  const vendorDirs = opts.vendorDirs ?? DEFAULT_VENDOR_DIRS;
  const segments = f.split('/');
  for (const dir of vendorDirs) {
    if (segments.includes(dir)) return false;
  }

  // Anything still absolute after relativization is outside the workspace.
  if (path.posix.isAbsolute(f) || /^[A-Za-z]:\//.test(f)) return false;
  if (f.startsWith('<REDACTED:home>')) return false;

  return true;
}

/** True when the path looks like bundler output rather than authored source. */
export function looksBundled(file: string): boolean {
  const f = toPosix(file).toLowerCase();
  return (
    /\/(?:dist|build|out|\.next|\.nuxt)\//.test(f) ||
    /[.-][a-f0-9]{8,}\.(?:js|mjs|cjs)$/.test(f) ||
    /\.min\.js$/.test(f) ||
    /\/chunk-[a-z0-9]+\.js$/.test(f)
  );
}
