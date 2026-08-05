/**
 * @omni/core — the vscode-free half of the product.
 *
 * PLAN-00-OVERVIEW.md §2, the one architectural rule: nothing in this package
 * may import `vscode`. Enforced by an ESLint rule and, independently, by
 * `packages/core/test/boundary.test.ts` so the exit gate fails even if lint is
 * skipped.
 */

export * from './incident/index.js';
export * from './store/index.js';
export * from './capture/index.js';
export { detectProject } from './project/detect.js';
export type { DetectOptions } from './project/detect.js';
export { redact, redactText, redactDeep, findSecrets, REDACTION_PLACEHOLDER_RE } from './redact.js';
export type { RedactionResult, RedactionHit, SecretKind } from './redact.js';
export { stripAnsi } from './ansi.js';
export {
  toPosix,
  normalizeFilePath,
  relativizePath,
  isProjectOwnedPath,
  looksBundled,
} from './paths.js';
