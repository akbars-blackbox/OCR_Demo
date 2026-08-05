# Phase 4 — Repair, Verification & Consolidation

**Goal:** Turn a `Diagnosis` into a patch the agent has *already proven works*, present it for human approval, and feed what was learned back into memory.

**Prerequisite:** Phase 3 gate green.

**The contract, stated once and enforced by tests:** the agent never writes to the user's working tree. It writes to a disposable git worktree, verifies there, and hands back a diff. Applying is a human action. **This holds regardless of what triggered the diagnosis** — a human clicking "Diagnose," or a Phase 6 connector reacting to a Slack message or PR comment. An incoming message is a request to prepare a fix, never a request to ship one.

---

## 1. The verification loop

```
Diagnosis
   ↓
create worktree  ──────────────┐
   ↓                            │
generate patch                  │
   ↓                            │
apply in worktree               │  ≤ 3 attempts
   ↓                            │  escalating effort
build / typecheck               │  medium → high → xhigh
   ↓                            │
run targeted tests              │
   ↓                            │
  pass? ── no ──→ feed failure ─┘
   ↓ yes
run broader suite (regression check)
   ↓
present verified diff → human approves → apply to working tree
   ↓
consolidate into memory
   ↓
destroy worktree
```

**"Verified" means the agent ran the tests and they passed.** Everything about the product's credibility rests on that word being literally true, so the UI must never label an unverified patch as verified — and the schema should make that state unrepresentable.

---

## 2. Worktree sandbox

```ts
// packages/core/src/repair/sandbox.ts
// Backend-agnostic by design — see §2e. This is the v1 (git-worktree) implementation
// of a Sandbox; nothing in the interface below assumes git-worktree specifics.
interface Sandbox {
  readonly backend: 'git-worktree';    // 'docker' | 'remote' are future values, not future interfaces
  path: string;
  baseSha: string;
  envFingerprint: string;      // hash of lockfile(s) + language runtime version — see §6 (staleness check)
  create(): Promise<void>;    // git worktree add --detach <tmp> <sha>
  applyPatch(diff: string): Promise<ApplyResult>;
  run(cmd: Command, opts: { timeoutMs: number }): Promise<RunResult>;
  diff(): Promise<string>;    // final patch vs baseSha
  destroy(): Promise<void>;   // git worktree remove --force
}
```

**Details that will bite otherwise:**

- **Uncommitted changes.** The bug usually lives in *unsaved or uncommitted* work, so a worktree at `HEAD` won't reproduce it. Snapshot the dirty state: `git stash create` (which makes a commit object without touching the index or working tree), then base the worktree on that object. If the repo has no commits at all, fall back to copying the tree.
- **Dependencies.** `node_modules` / `.venv` are not in git. Symlink or hardlink them into the worktree rather than reinstalling — reinstalling turns a 5-second setup into 3 minutes and will make the feature feel broken. Verify the symlink strategy works on Windows (may need developer mode or junctions).
- **Untracked-but-required files.** `.env`, local configs. Copy files matching a configurable allowlist, **post-redaction awareness** — the agent may read them, but their values must not reach memory or the API.
- **Cleanup.** Always destroy in a `finally`. Also sweep orphaned worktrees on activation — a crashed session must not leave gigabytes behind. `git worktree prune` on startup.
- **Concurrency.** One sandbox per incident, hard cap of 2 concurrent — **and** the cap checks file overlap, not just count: two concurrent incidents whose patches touch any of the same files are serialized rather than run in parallel, even if the raw count is under 2. Running them concurrently would let either one's `git apply` to the real tree race the other, which is a version of Problem 7 below one step earlier in the pipeline.

### 2a. Write tools reject paths outside the sandbox — enforced, not assumed

A second, mechanical layer beneath "the agent's write tools only exist inside the sandbox": each write-capable tool implementation (`applyPatch`, any future `edit`/`write_file`) resolves its target path and asserts it's inside the active `Sandbox.path` before touching the filesystem, rejecting otherwise — adapted from Claude Code's own worktree-isolation enforcement (`PROMPT-PATTERNS.md` §6), where file edits outside an isolated worktree are rejected at the tool level rather than merely discouraged by which tools are wired up. Cheap to add, and it converts "we don't give the agent a tool that reaches outside the worktree" from an architectural default that a future refactor could quietly break into a check that fails loudly if it ever does.

### 2c. Every destructive path shares one blocklist

`run()` and `applyPatch()` both route through `packages/core/src/security/hardline.ts` (defined in Phase 3 §4) before executing anything. This is a second, independent check beneath the scope guard in §4 below and the verification-adapter allowlists in §3 — a patch that somehow generates a hunk invoking `rm -rf`, a force-push, or a write under `~/.ssh` is refused at this layer even if it slipped past everything upstream. Like Phase 3's copy, this floor has no configuration path that disables it — not `omni.integrations.writeAllowlist`, not a future confidence-tier auto-apply mode, nothing.

### 2d. The sandbox *is* the security boundary

State this as an explicit design principle, because it resolves a question that would otherwise nag at every future feature: **once inside the disposable worktree, the agent's own actions — reading files, running the build, running tests, writing scratch output — need no per-action human confirmation.** The worktree is thrown away regardless of what happens inside it; there is nothing to protect there that isn't already protected by disposability. All the approval friction belongs at exactly one place: the boundary between the worktree and the real working tree, which is the Apply button in §6. Do not add "are you sure?" prompts for intermediate steps inside the sandbox — they would train users to click through confirmations mindlessly, which weakens the one confirmation that actually matters.

### 2e. Backend abstraction

The `Sandbox` interface is written to support more than git-worktree even though git-worktree is the only implementation this phase ships. Concretely: nothing in the interface assumes a local filesystem path is reachable from the extension host (a future Docker or remote backend might expose `path` as a container-internal path with a separate copy-out step), and `run()` takes a `Command` value object rather than a raw shell string so a remote backend can serialize it over RPC. Do not build the abstraction further than this — no plugin registry, no backend-selection UI — just don't paint the interface into a git-worktree-only corner. A future "run verification on someone else's machine" or "isolate untrusted repos in a real container" feature should be a new class implementing `Sandbox`, not an interface break.

---

## 3. Verification adapters

```ts
interface VerificationAdapter {
  readonly language: 'ts' | 'js' | 'python';
  detect(profile: ProjectProfile): boolean;
  typecheck?(sandbox: Sandbox): Promise<CheckResult>;
  build?(sandbox: Sandbox): Promise<CheckResult>;
  testsFor(location: SourceLocation): Promise<TestSelector[]>;   // targeted first
  runTests(sandbox: Sandbox, selector?: TestSelector[]): Promise<TestResult>;
  parseFailures(output: string): TestFailure[];
}
```

### JS/TS adapter
- Typecheck: `tsc --noEmit` when a `tsconfig.json` exists.
- Tests: detect vitest / jest / node:test from `package.json`.
- **Targeted selection:** map the changed file to its test file by convention (`src/foo.ts` → `src/foo.test.ts`, `__tests__/foo.test.ts`), plus any test importing it (cheap grep). Run those first — a 2-second targeted run beats a 90-second full suite, and the loop runs up to 3 times.
- Playwright: run only if the incident originated from a browser signal.

### Python adapter
- Typecheck: `mypy` / `pyright` if configured; skip silently if not.
- Tests: `pytest` with `-x --tb=short` for speed during the loop.
- Targeted: `pytest <path>::<test>` derived from the changed module, plus `--lf` (last-failed) on retries.
- Parse `FAILED` blocks and assertion diffs — reuse the Phase 1 `pytest.ts` parser.

**No test suite exists?** Degrade honestly: run build/typecheck only and label the result **`unverified`**, not `verified`. Optionally offer to generate a regression test *first*, then fix — which is a genuinely great feature and a good v1.1, not a v1 requirement.

### Migrations are an automatic downgrade, not a special test

If a proposed patch touches a path matching common migration conventions (`migrations/`, `alembic/versions/`, `prisma/migrations/`, a bare `*.sql` under a migrations directory, Django's `*/migrations/*.py`), force the result to **`unverified`** regardless of whether the sandbox's tests pass. The reason is structural, not a missing feature: the worktree sandbox has no real database to apply the migration against, so a green test run proves the *code* is syntactically plausible and proves nothing about whether the migration actually runs. Flag it distinctly in the review UI ("contains a database migration — verify manually against a real database") rather than folding it into the generic "no test suite" unverified case, since the reason a human needs to look closer is different and worth saying so.

---

## 4. Patch generation

Separate model call from diagnosis, with the diagnosis and its evidence as input.

- **Format: unified diff, produced via structured output** with a schema requiring `{ file, hunks[] }`. Do not ask for free-form patch text and regex it out.
- Alternative worth benchmarking: give the model an `edit` tool (`str_replace`-style, exact-match, one occurrence) instead of asking for a diff. Exact-match string replacement fails loudly on drift, whereas a malformed diff fails confusingly. **Benchmark both; the edit tool will probably win.**
- `output_config.task_budget: { type: "tokens", total: 40000 }` with beta `task-budgets-2026-03-13` (minimum 20 000). This makes the model pace itself across the repair loop and wrap up gracefully rather than being cut off by `max_tokens` — which is a different, unaware limit.
- Effort escalation across attempts: `medium` → `high` → `xhigh`.
- **Scope discipline in the prompt.** Sonnet 5 will otherwise tidy adjacent code. Instruct explicitly:
  > *"Change only what is required to fix the diagnosed root cause. No refactoring, no added abstractions, no error handling for conditions that cannot occur, no comment cleanup in untouched code."*
  Then **enforce it mechanically**: reject patches touching more than 3 files or more than 60 changed lines without explicit user opt-in. Prompt instructions are guidance; a line-count check is a guarantee.

---

## 5. Failure feedback

When verification fails, the next attempt receives: the patch that was tried, the exact build/test output, and which assertion failed. Not a summary — the raw output, bounded.

Attach `clear_tool_uses_20250919` context editing so earlier failed attempts' tool results don't accumulate. The *conclusions* stay in the conversation; the bulk output does not.

After attempt 3, stop. Present the best attempt clearly marked **"could not verify"**, with the failure output and what was ruled out. This is a legitimate and useful outcome — a debugging partner that says "I tried three things, here's what I learned, here's where I'd look next" is more valuable than one that confidently ships a broken patch. Write the ruled-out list to memory; it makes the next attempt on the same bug cheaper.

---

## 6. Review UI

- Native `vscode.diff` view — do not build a custom diff renderer.
- Panel above the diff: root cause, confidence, evidence links, "verified: 12 tests passed in 3.2s" or "unverified: no test suite detected", and cost.
- Actions: **Apply** / **Apply & Commit** / **Reject** / **Retry with guidance** (free-text steer, feeds a new attempt).
- **Reject requires a one-line reason.** This is the highest-value training signal in the entire product — it goes straight into memory as a negative example, and it's what makes the agent get better at *your* codebase specifically.
- Apply = `git apply` the verified patch to the real working tree. Never a direct file write; `git apply` gives conflict detection for free if the user edited in the meantime — but see the staleness check below, which catches most conflicts before `git apply` ever runs and gives a much clearer message than its native output does.

### Staleness check before Apply is enabled

Two things can go stale between "verification passed in the sandbox" and "human clicks Apply," and both get caught the same way: at sandbox-creation time, hash every file the eventual patch might touch **plus every lockfile** (`package-lock.json` / `pnpm-lock.yaml` / `poetry.lock` / `uv.lock`, whichever the project uses) in the real working tree, alongside `envFingerprint` from the `Sandbox` interface (§2). Immediately before the Apply button is enabled, re-hash the same set in the real tree and compare.

- **Source files changed** (the concurrent-edit case: user kept editing while the agent worked) → block Apply, show "files changed since diagnosis — re-verify?" and require a fresh verification pass rather than trusting `git apply`'s native conflict output, which is accurate but not friendly.
- **Lockfiles changed** (the environment-drift case: `pip install` happened, `npm install` picked up a new patch version, mid-flight) → don't block Apply, since the code fix itself may still be correct, but surface a non-blocking warning: "verified under a dependency snapshot different from the one currently installed." Silently trusting a stale verification here is how you end up with a "verified" badge that quietly stopped meaning anything.

This is one mechanism doing double duty rather than two features — the same hash-and-compare check, run against two different file sets, catches both problems without asking the sandbox to become a full container image (which would contradict the "no Docker dependency" decision this phase is built around).

**For fixes triggered by a Phase 6 connector** (no human at the VS Code window when the request arrives), the review surface moves to where the request came from: push the verified diff to `omni/fix-<slug>` (Phase 2's session-slug generator, reused rather than a raw incident id — see `PHASE-2-MEMORY.md` "Session slug generation") — never the PR's own branch, never a branch someone else owns — and comment a link on the originating PR or Slack thread. The approval click happens there instead of in this panel, but it is still a required human click.

---

## 7. Consolidation on outcome

Every terminal outcome writes to memory. This closes the loop that makes Phase 2 worth having, and — for the crash-safety reasoning in Phase 2 §4 to hold — the write order below is not arbitrary: it goes disk-cheap-and-idempotent first, real-tree-mutation second, index last.

**On approved fix, in this order:**
1. Write full transcript to `sessions/<date>-<llm-slug>.md`. Plain file write, safe to redo if interrupted.
2. Append to `memory/<today>.md`: fingerprint, symptom, root cause, the fix, files touched, verification result. Same safety profile as step 1.
3. `git apply` the verified patch to the real working tree (the actual point of no return in this sequence).
4. Reindex the changed memory files.

If the process dies between steps 1–2 and step 3, the worst case is an orphaned session note describing a fix that was never applied — annoying, human-legible, and harmless. If it dies between step 3 and step 4, Phase 2's reconciliation pass (§4) notices the index is behind and reindexes on next activation, which is exactly what "the index is disposable and rebuildable" was designed to make safe. The one ordering this sequence deliberately avoids is applying to the real tree *before* the transcript exists — that would make "what did the agent just do to my code" briefly unanswerable if something crashed at exactly the wrong moment.

5. Queue a candidate for `MEMORY.md`: the generalizable fact ("`useData` returns `{data, error}` and does not handle 401 — callers must guard"), **not** the specific fix.
6. If the user gave guidance via "Retry with guidance", queue a `USER.md` candidate as a dated directive.
7. **Queue a candidate for `PROCEDURES.md`** (Phase 2 §2a) — but only when this fix's *strategy* (not its specific diff) matches the strategy behind a previously verified fix for a **different fingerprint**. One successful fix is an instance; two successful fixes sharing a strategy across genuinely different bugs is a pattern worth generalizing. Write the strategy in symptom → approach form, generalized enough to apply to a bug that hasn't happened yet, and dedupe against existing `PROCEDURES.md` entries the same way `MEMORY.md` dedupes (§8 below and Phase 2 §7). This gate is intentionally stricter than `MEMORY.md`'s three gates — recall frequency doesn't apply to a strategy that's only been tried twice, so "≥2 distinct fingerprints, same generalized strategy" is the whole gate for this file.

**On rejection:** record the rejection reason as negative knowledge in today's daily note. Do not promote it to `MEMORY.md` or `PROCEDURES.md` — one rejection isn't a pattern, and the recall-frequency / distinct-fingerprint gates exist precisely for this.

**On verification failure:** record what was tried and ruled out.

`MEMORY.md` candidates go through Phase 2's three gates (score, recall frequency, query diversity) plus dedupe-on-promote; `PROCEDURES.md` candidates go through the distinct-fingerprint gate above plus the same dedupe mechanism. **Nothing writes to either file directly from this phase** — that discipline is what keeps both files readable a year from now.

---

## 8. Task breakdown

1. `Sandbox` implementation: worktree create/destroy, dirty-state snapshot via `git stash create`, dependency linking, orphan sweep on activation, `envFingerprint` computation (lockfile hash + runtime version).
2. Windows validation of symlink/junction strategy — do this early, it's the likeliest platform blocker.
3. `VerificationAdapter` interface + JS/TS implementation + targeted test selection + migration-path detection → automatic `unverified` downgrade.
4. Python adapter + targeted `pytest` selection.
5. Patch generation: structured-output diff path **and** `edit`-tool path, both behind one interface, benchmarked against each other. Wire `applyPatch`/`run` through `hardline.ts` (Phase 3 §4).
6. Repair loop orchestrator: attempts, effort escalation, task budget, failure feedback, context editing.
7. Scope guard: file/line-count limits with explicit opt-in override.
8. Review UI: diff view, verification badge, actions, mandatory reject reason.
9. Staleness check: hash source files + lockfiles at sandbox creation, re-check before enabling Apply; `git apply` path with conflict detection and a clear message when the tree moved underneath.
10. Consolidation writers, in the crash-safe order from §7, including the `PROCEDURES.md` candidate queue (distinct-fingerprint gate) alongside the `MEMORY.md`/`USER.md` candidate queues into Phase 2's sweep.
11. Extend `packages/evals` to score end-to-end fix rate, not just diagnosis.

---

## 9. Exit gate

Against the 16 seeded bugs:

1. **Verified fix rate ≥ 50% (8/16).** Verified means tests actually passed in the sandbox.
2. **Zero regressions:** for every applied fix, the pre-existing test suite passes at the same rate or better. Any patch that breaks a previously-passing test is a gate failure, not a warning.
3. **Zero writes to the user's working tree** without approval — proven by a test that snapshots a hash of every workspace file before a full repair run and asserts it unchanged until Apply is clicked.
4. **Orphan test:** kill the extension host mid-repair; on restart, zero leftover worktrees and zero leftover temp dirs.
5. **Dirty-state test:** an uncommitted bug is reproduced in the sandbox (proving the `stash create` path works). This is the most likely silent failure in the phase.
6. **Scope guard:** a deliberately over-broad patch (5 files) is rejected without opt-in.
7. **Cost:** mean end-to-end cost (diagnose + repair + verify) **< $0.40 per incident**; p95 < $0.90.
8. **Memory loop closes:** after a full 16-bug run, `MEMORY.md` has grown by ≥3 and ≤10 lines. Fewer than 3 means the gates are too strict; more than 10 means it's becoming a landfill. Both are failures.
9. **Second-run test:** re-run the same 16 bugs with warm memory. Fix rate ≥ first run, cost **< 40%** of first run. This demonstrates the compounding claim empirically.
10. Windows + one Unix-like OS, both green.
11. **Connector parity (Phase 6):** re-run gate #3's workspace-hash-unchanged-until-approval snapshot test with a simulated Slack- or GitHub-triggered incident. Same guarantee, same zero-tolerance.
12. **Staleness gate:** edit a file the patch touches in the real workspace after verification completes but before Apply is clicked — Apply is blocked and a re-verify is required. Separately, mutate a lockfile after verification — Apply proceeds but the drift warning is shown. Both proven with automated tests, not manual clicking.
13. **Migration gate:** a fixture bug fixed via a change under `migrations/` is labeled `unverified` in the review UI even when the sandbox's own tests pass, with the distinct "contains a database migration" message.
14. **Hardline floor gate:** attempt a patch whose diff would execute a blocklisted pattern via `applyPatch`/`run` — refused in code, with every permissive setting enabled simultaneously.
15. **Procedural promotion gate:** seed two fixture bugs with genuinely different fingerprints but the same underlying strategy; after both are fixed and approved, `PROCEDURES.md` contains exactly one generalized entry — not two, not zero, and not a fact-shaped entry that belongs in `MEMORY.md` instead.

---

## 10. Risks

| Risk | Mitigation |
|---|---|
| Worktree deps break the build (native modules, lockfile drift) | Link rather than reinstall; detect native modules and fall back to full install with a progress indicator |
| Windows symlink permissions | Validate in task 2, before building on the assumption; junctions as fallback |
| Targeted test selection misses the relevant test | Always run the broader suite before presenting, even if the targeted run passed |
| Model writes a patch that passes tests but is wrong | Test coverage is the ceiling on trust — say so in the UI. The regression-test-first feature (v1.1) is the real answer. |
| Repair loop cost spiral | Task budget + 3-attempt cap + hard per-incident USD ceiling that aborts |
| `MEMORY.md` grows too fast once repairs feed it | Gate #8 catches it numerically rather than by vibes |
| A "verified" fix silently applies against a database schema it can't actually reach | Migration-path detection forces `unverified` — §3, gate #13 |
| User's uncommitted edits get clobbered by a stale Apply | Staleness check on source files, blocking — §6, gate #12 |
| Verification result is stale relative to the currently-installed dependencies | Staleness check on lockfiles, non-blocking warning — §6, gate #12 |
| `PROCEDURES.md` gets polluted by one-off fixes that never repeated | Distinct-fingerprint gate requires ≥2 genuinely different bugs sharing a strategy — §7, gate #15 |

---

## 11. Definition of done

Break a fixture app. Click Diagnose, then Fix. Watch it try, fail once, try again, and pass. Read a two-file diff with a green "12 tests passed" badge. Click Apply. Then break the *same* bug in a different file next week and watch it resolve in four seconds because it remembered — and be able to open `MEMORY.md` and read the sentence that made that possible.
