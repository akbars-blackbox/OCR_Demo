/**
 * Fingerprint behaviour. PHASE-1-SENSING.md §2 and exit gate §5.2.
 *
 * The gate tests both directions on the 16 seeded bugs (see fixtures.test.ts):
 * identical across repeated runs of one bug, different across all sixteen. This
 * file tests the *mechanism* underneath that — which of the things that vary
 * between two runs are supposed to be erased, and which are supposed to
 * survive because they identify the bug rather than the run.
 */

import { describe, expect, it } from 'vitest';
import { computeFingerprint, normalizeMessage, FINGERPRINT_VERSION } from '../src/incident/fingerprint.js';
import type { Frame } from '../src/incident/types.js';

function frame(overrides: Partial<Frame> = {}): Frame {
  return {
    file: 'src/api/client.ts',
    line: 22,
    column: 14,
    symbol: 'fetchJson',
    isProjectOwned: true,
    raw: '    at fetchJson (src/api/client.ts:22:14)',
    ...overrides,
  };
}

const base = {
  kind: 'runtime' as const,
  language: 'ts' as const,
  message: "TypeError: Cannot read properties of undefined (reading 'items')",
  frames: [frame()],
};

describe('normalizeMessage()', () => {
  it('erases values that differ between runs of the same bug', () => {
    const cases: Array<[string, string]> = [
      ['took 1523ms', 'took <n>ms'],
      ['at 0x7ffee3b4c1a0', 'at <addr>'],
      ['request 550e8400-e29b-41d4-a716-446655440000 failed', 'request <uuid> failed'],
      ['2026-08-05T12:34:56.789Z started', '<ts> started'],
      ['connect http://localhost:5174/api', 'connect <url>'],
      ['in /Users/someone/proj/src/a.ts:12:4', 'in <path>'],
      ['sha 3f2a9c1b8e7d6f5a4b3c2d1e0f9a8b7c', 'sha <hex>'],
    ];
    for (const [input, want] of cases) {
      expect(normalizeMessage(input), input).toBe(want);
    }
  });

  it('keeps the tokens that identify which error this is', () => {
    // Blanking these would merge every type error into one fingerprint, which
    // is the "too coarse" failure the gate checks for.
    expect(normalizeMessage("TS2304: Cannot find name 'foo'")).toContain('TS2304');
    expect(normalizeMessage('Error [ERR_MODULE_NOT_FOUND]: nope')).toContain('ERR_MODULE_NOT_FOUND');
    expect(normalizeMessage('connect ECONNREFUSED')).toContain('ECONNREFUSED');
    expect(normalizeMessage('Request failed with status 401')).toContain('401');
  });

  it('keeps quoted identifiers but erases quoted data', () => {
    expect(normalizeMessage("Cannot find name 'getUser'")).toContain("'getUser'");
    expect(normalizeMessage("KeyError: 'user_8412'")).not.toContain('8412');
  });

  it('collapses two runs of the same bug to the same template', () => {
    const a = normalizeMessage('Request to http://localhost:5173/api/users/91 failed after 812ms');
    const b = normalizeMessage('Request to http://localhost:4001/api/users/7 failed after 45ms');
    expect(a).toBe(b);
  });
});

describe('computeFingerprint()', () => {
  it('is stable across repeated computation', () => {
    expect(computeFingerprint(base).fingerprint).toBe(computeFingerprint(base).fingerprint);
  });

  it('carries a version prefix', () => {
    expect(computeFingerprint(base).fingerprint.startsWith(`${FINGERPRINT_VERSION}:`)).toBe(true);
  });

  it('ignores the line number, so editing above the bug does not change it', () => {
    // The single most common way to make a fingerprint too fine: a bug's
    // identity must not change because someone added an import.
    const moved = { ...base, frames: [frame({ line: 40, column: 2 })] };
    expect(computeFingerprint(moved).fingerprint).toBe(computeFingerprint(base).fingerprint);
  });

  it('ignores volatile values inside the message', () => {
    const other = {
      ...base,
      message: "TypeError: Cannot read properties of undefined (reading 'items')",
    };
    expect(computeFingerprint(other).fingerprint).toBe(computeFingerprint(base).fingerprint);
  });

  it('changes when the file changes', () => {
    const elsewhere = { ...base, frames: [frame({ file: 'src/api/other.ts' })] };
    expect(computeFingerprint(elsewhere).fingerprint).not.toBe(computeFingerprint(base).fingerprint);
  });

  it('changes when the failing symbol changes', () => {
    const elsewhere = { ...base, frames: [frame({ symbol: 'loadItems' })] };
    expect(computeFingerprint(elsewhere).fingerprint).not.toBe(computeFingerprint(base).fingerprint);
  });

  it('changes when the message means something different', () => {
    const other = { ...base, message: "TypeError: Cannot read properties of null (reading 'user')" };
    expect(computeFingerprint(other).fingerprint).not.toBe(computeFingerprint(base).fingerprint);
  });

  it('changes when the kind changes', () => {
    expect(computeFingerprint({ ...base, kind: 'build' }).fingerprint).not.toBe(
      computeFingerprint(base).fingerprint,
    );
  });

  it('anchors on the first project-owned frame, not the first frame', () => {
    const withVendor = {
      ...base,
      frames: [
        frame({ file: 'node_modules/undici/index.js', symbol: 'fetch', isProjectOwned: false }),
        frame(),
      ],
    };
    expect(computeFingerprint(withVendor).fingerprint).toBe(computeFingerprint(base).fingerprint);
  });

  describe('confidence', () => {
    it('is high for a located, project-owned error', () => {
      expect(computeFingerprint(base).confidence).toBeGreaterThanOrEqual(0.9);
    });

    it('drops when no frame belongs to the project', () => {
      const vendorOnly = {
        ...base,
        frames: [frame({ file: 'node_modules/x/index.js', isProjectOwned: false })],
      };
      expect(computeFingerprint(vendorOnly).confidence).toBeLessThan(0.9);
    });

    it('drops when there is no stack at all', () => {
      expect(computeFingerprint({ ...base, frames: [] }).confidence).toBeLessThan(0.9);
    });

    it('is lowest for conversational sources, which have nothing to anchor on', () => {
      // Phase 6: a Slack message describing a bug is a search hint, never a
      // ground-truth join key, and that is encoded here rather than left to
      // each caller to remember.
      const conversational = computeFingerprint({ ...base, anchorless: true });
      expect(conversational.confidence).toBeLessThanOrEqual(0.4);
      expect(conversational.fingerprint).not.toBe(computeFingerprint(base).fingerprint);
    });
  });
});
