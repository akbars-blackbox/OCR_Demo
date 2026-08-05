# Phase 8 — Timeline & Rollback

**Goal:** Every applied fix (and any moment worth marking manually) becomes an instantly restorable checkpoint — code and memory together, atomically, stored natively in git, restorable only on this machine.

**Prerequisite:** Phase 4 gate green (checkpoints are created at the Apply step) and Phase 2 gate green (checkpoints capture `.omni/` state). Can be built alongside Phase 7 — they cross-reference but don't block each other.

**Where this came from:** a friend's guardrail review called automatic rollback the weakest-rated area of the architecture (⭐⭐☆☆☆) and proposed a Timeline engine as the fix. Separately, and earlier in this same design process, a different set of friends raised seven checkpoint/versioning problems (Git+SQLite inconsistency, external resources, environment drift, concurrent writers, among others) in a context that turned out to be about exactly this feature. Four of those seven problems — 1, 3, 4, and 7 — apply here more directly than they applied anywhere else in this plan, and §5 below revisits each by number.

---

## 1. Scoped decisions (confirmed, not defaults to revisit casually)

| Question | Decision |
|---|---|
| Trigger | Automatic on every Phase 4 applied fix, **plus** a manual `Omni: Checkpoint Now` command |
| Capture | Git working-tree state **and** `.omni/` memory state, atomically, as one checkpoint |
| Restore scope | Local only — this machine, this working tree. No cross-machine sync. |
| Storage | Native git refs in the project's own `.git` object database — no second repo, no separate storage engine |

The local-only and native-git-refs decisions aren't arbitrary — they're the only choices consistent with every other locked decision in this plan (no Docker, no cloud dependency, git-worktree-based sandboxing throughout Phase 4). A cross-machine Timeline is a real feature, but it's a sync-backend-and-auth project, not an extension of this one — it belongs in v2's cross-repo/org tier (`PHASE-5-PRODUCT.md` §7), not here.

---

## 2. Storage design

**One git repository, two ref namespaces, never touching normal history.** `.omni/` is git-ignored in the main working tree (`PHASE-5-PRODUCT.md` §1) — checkpointing it doesn't change that. Both the code snapshot and the memory snapshot are built as ordinary git commit objects via plumbing commands, stored under a dedicated ref namespace that never appears in `git log`, `git status`, or any branch:

```
refs/omni/timeline/<checkpointId>/code      — git commit-tree of the working tree at that moment
refs/omni/timeline/<checkpointId>/memory    — git commit-tree of .omni/'s contents at that moment
refs/omni/timeline/<checkpointId>/meta      — a git note (or a small blob) carrying the manifest
```

`<checkpointId>` is a sortable, unique id (ULID or timestamp+random suffix) shared by all three refs for one checkpoint, so they're always associated as a single atomic unit.

**Building the memory snapshot** reuses exactly the mechanism Phase 4 §2's dirty-state handling already established for the working tree (`git hash-object` + `git mktree` + `git commit-tree`, the same plumbing `git stash create` uses under the hood) — applied to `.omni/`'s files instead. No new technique, just the same one pointed at a second directory.

**Manifest fields:** `checkpointId`, `createdAt`, `trigger` (`auto-fix` | `manual`), `incidentId` (if `auto-fix`), a human-readable label (`"Fixed null deref in dashboard.tsx"` for auto, user-provided for manual), and the code/memory ref names.

### Crash safety — the same discipline as Phase 2's write-ahead journal, applied here

This is directly Problem 1 from the friends' original list (checkpoint saved, git commit succeeds, then the process crashes before the index catches up — now the two disagree) — and it gets the same fix already proven in `PHASE-2-MEMORY.md` §4: **write the manifest first, write-ahead, before either git object is created.** If the process dies after the manifest is journaled but before both refs exist, the reconciliation pass (the same one Phase 2 already runs on activation) finds a manifest with a missing or incomplete ref pair and surfaces it as an incomplete checkpoint — never silently completes it with guessed data, never silently pretends it doesn't exist. A checkpoint is only ever considered valid once its manifest and both refs are confirmed present and matching.

---

## 3. Restore

Restoring touches the **real working tree directly** — this is the one place in the whole plan where that happens outside Phase 4's sandbox-then-approve flow, and it needs guardrails of its own, not a pass on the ones everywhere else.

**The restore is never destructive, by construction:** before moving the working tree to an old checkpoint's state, automatically create a *new* checkpoint of the current state first. Restoring is then just "create a safety checkpoint, then make the tree match an existing one" — nothing is ever overwritten without a checkpoint of it existing first, and "undo the restore" is just restoring forward again. This is the same "never silently destroy, human always has an out" principle already running through Phase 2 (memory tool never deletes curated files) and Phase 4 (nothing applies without approval), applied to the one new operation that touches the real tree directly.

**Sequence for `Omni: Restore Checkpoint <id>`:**
1. Diff preview: what changes in the working tree, what changes in `.omni/`, shown before anything happens.
2. If the current working tree has uncommitted changes not yet captured in any checkpoint, warn explicitly — this is Problem 7 (concurrent writers) again, now protecting the user's own in-progress work from a restore instead of protecting it from a stale agent patch.
3. Auto-checkpoint the current state (the non-destructive guarantee above).
4. Apply the target checkpoint's code tree to the working directory.
5. Apply the target checkpoint's memory tree to `.omni/`.
6. Reindex (Phase 2's index is disposable and rebuildable — this is exactly the case that principle exists for).

**Two honest limitations, stated rather than hidden — both are Problems 3 and 4 from the friends' original list, unresolved here for the same reason they were unresolved in Phase 4:**
- **Restoring never touches a real external database, API, or any service outside this project's files.** A checkpoint captures code and Omni's memory — nothing else. If a checkpointed moment depended on a since-changed database schema, restoring the code does not restore the schema. Surface this explicitly in the restore confirmation whenever the checkpoint's diff touches a migration path (reuses Phase 4 §3's migration-detection logic).
- **Restoring does not reinstall dependencies.** If the target checkpoint's `package.json`/lockfile differs from what's currently installed, surface a warning ("this checkpoint's dependencies differ from what's installed — consider reinstalling") rather than silently leaving `node_modules` mismatched — the same staleness framing Phase 4 §6 already uses for lockfile drift, reused rather than reinvented.

---

## 4. Retention

Native git refs mean checkpoints accumulate in the object database indefinitely unless pruned — the same growth concern already flagged for the memory index (`PHASE-2-MEMORY.md` §11, `PHASE-5-PRODUCT.md` §9).

- Keep **all** manual checkpoints — they're rare and intentional.
- Keep the last **50** automatic (fix-triggered) checkpoints, and prune automatic checkpoints older than **90 days** beyond that, via `git update-ref -d` on the stale refs followed by a periodic `git gc`.
- Both numbers are settings (`omni.timeline.autoRetentionCount`, `omni.timeline.autoRetentionDays`), not hardcoded — a project that fixes bugs constantly will want a shorter window than one that fixes one a month.
- **Explicitly out of scope, same boundary as everywhere else in this plan:** large binary assets bloat every checkpoint the same way they'd bloat any git history — this inherits Phase 5 §7's "explicitly out of scope: ML artifact and checkpoint versioning" boundary rather than solving it. A project with multi-GB assets will see that cost reflected in checkpoint size; that's a known, stated limitation, not a bug to fix here.

---

## 5. Revisiting the friends' four problems, now that there's a real feature to apply them to

| # | Problem (original framing) | How this phase resolves it |
|---|---|---|
| 1 | DB/Git inconsistency after a crash mid-checkpoint | Write-ahead manifest + reconciliation pass — §2 |
| 3 | Restoring code doesn't restore external resources (DB schema) | Stated as an explicit, surfaced limitation, not silently ignored — §3 |
| 4 | Restoring code doesn't restore the environment (dependencies) | Lockfile-drift warning on restore, reusing Phase 4's existing mechanism — §3 |
| 7 | Concurrent writers (user editing while a restore happens) | Restore is non-destructive by construction — auto-checkpoint current state first — §3 |

Problems 2, 5, and 6 (large binaries, long-running training checkpoints, bulk generated-output versioning) remain out of scope for the same reason they were rejected in `PHASE-5-PRODUCT.md` §7 — this is a code-and-memory checkpoint system for a debugging tool, not an ML artifact/experiment tracker.

---

## 6. Integration points

- **Phase 4 §7 (consolidation on outcome):** add a step 5, after reindexing — create the automatic checkpoint. It captures the fully-settled post-fix state, including the daily-note entry from step 2. It will *not* yet include any `MEMORY.md`/`PROCEDURES.md` entry the later dreaming sweep might promote from this fix — Phase 2 §7 deliberately runs consolidation as a background sweep, not synchronously per-fix, and Phase 8 doesn't override that. A checkpoint captures memory state as of that moment, the same way a git commit captures code state as of that moment; later checkpoints capture later states.
- **Phase 7 (evaluation):** restore correctness, restore latency, and metadata consistency (manifest ↔ refs agreement) are a new metric category — add "Timeline / Rollback" as a row in Phase 7 §2's subsystem table, gated the same way as every other row: a one-time exit-gate test here, promoted to a continuous suite there.
- **`GUARDRAILS.md` §4:** this phase resolves the "pending" Rollback/Timeline guardrail — update that file's rating from ⭐⭐☆☆☆ once this phase's exit gate is green.

---

## 7. Task breakdown

1. Manifest format + write-ahead journal + reconciliation-on-activation (shared code path with Phase 2's existing reconciliation, not a parallel implementation).
2. Code-tree snapshot builder (reuses Phase 4's `git stash create`-adjacent plumbing).
3. Memory-tree snapshot builder (same plumbing, pointed at `.omni/`).
4. `Omni: Checkpoint Now` command (manual trigger) + automatic trigger wired into Phase 4 §7 step 5.
5. Restore command: diff preview, uncommitted-changes warning, auto-checkpoint-before-restore, apply code tree, apply memory tree, reindex.
6. Migration-path and lockfile-drift warnings on restore (reusing Phase 4 §3/§6 detection logic, not reimplementing it).
7. Retention: prune job (count + age thresholds), `git gc` scheduling.
8. Timeline UI: a simple chronological list (checkpoint label, trigger, timestamp, incident link if auto) with a "Restore" action per entry.
9. Extend `packages/evals` per Phase 7 §2's new Timeline row.

---

## 8. Exit gate

1. **Atomicity test:** kill the process between manifest write and ref creation; on restart, the incomplete checkpoint is detected and surfaced, never silently trusted.
2. **Round-trip test:** checkpoint → make further changes to both code and `.omni/` → restore → working tree and `.omni/` are byte-identical to the checkpointed state (modulo the new safety checkpoint the restore itself created).
3. **Non-destructive restore proof:** after restoring to an older checkpoint, "restore forward" to the checkpoint that existed immediately before the restore recovers the pre-restore state exactly.
4. **Uncommitted-work protection:** restoring with uncommitted changes present triggers the warning; proceeding still captures those changes in the auto-checkpoint before they're overwritten.
5. **Drift warnings:** a checkpoint whose lockfile differs from the currently-installed one triggers the dependency warning on restore; a checkpoint touching a migration path triggers the external-resource warning.
6. **Retention:** seed 60 automatic checkpoints and 3 manual ones; after the prune job runs, exactly 50 automatic + 3 manual remain, oldest automatic ones pruned first.
7. **Fix-loop integration:** running the Phase 4 16-bug suite produces exactly one automatic checkpoint per applied fix, each restorable and each correctly excluding fixes that were rejected or failed verification.
8. Windows + one Unix-like OS, both green.

---

## 9. Risks

| Risk | Mitigation |
|---|---|
| Checkpoint refs accumulate and bloat `.git` | Retention policy (§4), same growth discipline as the memory index |
| Restore silently clobbers uncommitted work | Non-destructive-by-construction design (§3) — there is no code path that restores without checkpointing current state first |
| User believes restore reverts a database or reinstalls dependencies | Explicit warnings on both, surfaced before restore completes, not buried in documentation |
| Memory snapshot and code snapshot drift out of atomic sync | Shared `<checkpointId>` across both refs + the manifest reconciliation check (§2) |
| Large-binary projects make every checkpoint expensive | Explicitly out of scope, inherited from `PHASE-5-PRODUCT.md` §7 — not solved, stated |

---

## 10. Definition of done

Apply a fix, keep working, realize ten minutes later it broke something else. Open the Timeline, see the fix labeled with the incident it came from, click Restore, watch both the code and `MEMORY.md`'s account of what happened revert together — and then restore forward again and get every bit of the intervening ten minutes back, because the restore itself was never destructive in the first place.
