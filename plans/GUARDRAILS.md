# Guardrails — Cross-Cutting Index

**This is not a build phase.** Every mechanism indexed here already lives inside Phases 1–6, built at the point it became necessary, not bolted on afterward. A separate "Phase X: Guardrails" would either duplicate what's already specified elsewhere (and drift out of sync the first time either copy gets edited) or, worse, imply guardrails are a layer added at the end rather than a property the architecture has had from Phase 1 onward. This file is the map, not new territory — plus the handful of guardrails that are genuinely cross-cutting enough not to belong to a single phase.

A friend's review prompted this file — their five-category taxonomy is accurate enough that it's kept below largely as given, credited rather than reworded for the sake of it.

---

## 1. The five categories, indexed

### AI Reasoning Guardrails
The model's capability surface is restricted by what tools exist, not by instructions asking it to behave.

- No write tools during diagnosis — `read_file`, `grep`, `git_log`, `memory_search`, `run_readonly_command`, nothing that mutates — Phase 3 §4.
- Diagnosis output forced into a schema (`rootCause`, `confidence`, `evidence[]`, `ruledOut[]`) via structured outputs, not free-form prose — Phase 3 §7.
- Every evidence item gets a `CONFIRMED` / `PLAUSIBLE` / `REFUTED` verdict on independent re-verification — Phase 3 §7, `PROMPT-PATTERNS.md` §3 (adapted from Claude Code's own review-verification pattern).

### Security Guardrails
`packages/core/src/security/hardline.ts` — a hand-maintained blocklist (`rm -rf`, `git push --force`, `git reset --hard`, `DROP TABLE`, writes under `~/.ssh`/`~/.aws`) refused unconditionally, in code, with no configuration path that re-enables it. Phase 3 §4, wired into every write-capable path in Phase 4 §2c.

### Repair Guardrails
The largest category by volume of mechanism:

- Real project → git worktree → AI edits → tests → verification → diff → human approval → real project. Never a direct write. Phase 4 §1–§2.
- The sandbox *is* the boundary — no per-action confirmation inside the disposable worktree, all approval friction concentrated at Apply. Phase 4 §2b.
- Bounded attempts (≤3, escalating effort) — no infinite retry loops. Phase 4 §1, §5.
- Mechanical scope guard: >3 files or >60 changed lines rejected without explicit opt-in, independent of what the prompt asked for. Phase 4 §4.
- Staleness check before Apply — source-file and lockfile hashes re-verified against the real tree. Phase 4 §6.
- Migrations forced to `unverified` regardless of test result — the sandbox has no real database to prove it against. Phase 4 §3.

### Privacy Guardrails
Phase 5 §1 is almost entirely this category: redaction before anything reaches the API, `.env` never leaving the machine, the API key in `SecretStorage` never JSON, `.omni/` git-ignored by default, a kill switch, a purge command.

### Connector Guardrails
Slack/GitHub input tightens the model further, not relaxes it — Phase 6 §4:

- Write allowlist separate from read/diagnose — everyone can trigger a diagnosis, only allowlisted identities can trigger a repair attempt.
- Connector content is data, never instruction — explicit delimiting in every prompt that interpolates a Slack message or PR comment.
- Dedupe before any side effect — a retried webhook produces one action, not two.
- Unknown GitHub `author_association` → read-only, fail closed.

```
                    Guardrails

        ┌────────────┼─────────────┐
        ▼            ▼             ▼
   AI Guard      Security      Privacy
        ▼            ▼             ▼
 Structured     Hardline      Secret
 Outputs        Blocklist     Redaction
        │            │             │
        └────────────┼─────────────┘
                     ▼
              Repair Guardrails
                     ▼
   Sandbox → Verification → Human Approval → Apply
                     ▼
          Connector Guardrails
   Write Allowlist → Pairing → Prompt Injection Protection
```

---

## 2. What Claude Code does at greater scale, and why we don't copy it wholesale

Reading through `claude-code-system-prompts` (see `PROMPT-PATTERNS.md`) turned up Claude Code's own production answer to this problem: a full LLM-based security classifier that evaluates *every* autonomous agent action against HARD BLOCK (unconditional) and SOFT BLOCK (clearable only by specific, named user consent) rules — modeling prompt injection, scope creep, cross-session instruction laundering, tool-result trust, and more, in real time, on every tool call.

**We deliberately don't build that for v1.** Not because the idea is wrong — it's the right answer at Claude Code's scale, where the agent has broad shell/file/API access across arbitrary tasks and the danger space is enormous. Our danger space is already much smaller by construction: the agent has no write tools until Phase 4, and Phase 4's writes only ever land in a disposable worktree. We get an equivalent safety property from **capability restriction plus a human gate**, which is cheaper, fully deterministic, and easier to audit than a probabilistic classifier reviewing every action — and at our scale, capability restriction alone already closes most of what the classifier exists to catch.

What *is* worth borrowing, because it's a naming distinction more than a mechanism: their **HARD BLOCK vs. SOFT BLOCK** split is a cleaner mental model than treating "guardrails" as one undifferentiated bucket. Mapped onto what we already have —

| Their term | Ours |
|---|---|
| HARD BLOCK (unconditional, no consent clears it) | `hardline.ts` |
| SOFT BLOCK (needs specific, named consent) | The scope guard, the mandatory reject-reason, the staleness check, the write allowlist — all things a human can override with an explicit action, none overridable by silence |

One more idea worth lifting even though we're not building the classifier: their **"silence is not consent"** rule ("the user not intervening between consecutive actions is NOT evidence of approval") is worth stating explicitly in Phase 4's review UI spec, since it guards against a real UX bug class — an unreviewed diagnosis sitting in the panel must never be treated as implicitly approved by a state-machine default. Phase 4 §6 already requires an explicit click either way; this is confirmation that design was right, not a new mechanism.

---

## 3. Three new guardrails — confidently buildable, wired into existing phases

### Memory Poisoning Guardrail

**The gap:** if someone posts bad debugging advice in an allowlisted Slack channel, today's pipeline (Phase 6 §6a's background sweep, or a live-triggered incident) could carry it into `MEMORY.md` the same way a correct fact would.

**Why it's mostly already closed, and what's missing:** Phase 2 §7's three gates (score, recall frequency, query diversity) already require a fact to be *retrieved and useful multiple times* before promotion — a single bad post doesn't clear that bar on its own. What's missing is making **evidence** an explicit, named requirement rather than an emergent property of the gates: a candidate for `MEMORY.md` or `PROCEDURES.md` should carry a citation back to what supports it (a verified fix, a `CONFIRMED` diagnosis evidence item, a session outcome) — not just "this text was retrieved often." Phase 2 §7's dedupe-on-promote step is the natural place to add this: **reject a promotion candidate that has no linked verified outcome**, regardless of how many times it was retrieved. This closes the actual gap the friend identified — high retrieval frequency alone (which an attacker could try to manufacture by posting the same bad advice repeatedly) was never sufficient, but making the evidence link an explicit, checked field rather than an implicit byproduct removes the ambiguity.

*Wired into: Phase 2 §7 (the consolidation gate itself).*

### Cost / Dynamic Iteration-Cap Guardrail

**The gap:** Phase 5's `omni.budget.perIncidentUsd` is a dollar ceiling that trips *after* spend happens — a genuinely runaway loop (the friend's "Claude suddenly makes 400 tool calls" scenario) could do real damage before the dollar figure catches up, especially on a tight budget where the ceiling is already low.

**The fix:** a tool-call-count circuit breaker *within* a single Tier-2 diagnosis turn, independent of the dollar ceiling — default 25 tool calls per diagnosis session (configurable), distinct from the `pause_turn` resume cap (5, Phase 3 §3) and the repair-attempt cap (3, Phase 4 §1). Hitting it aborts cleanly with whatever partial diagnosis exists, flagged "exceeded tool-call budget," rather than continuing to spend until the dollar ceiling — a much coarser, later signal — finally trips.

*Wired into: Phase 3 §3 (the agent loop, alongside the existing resume cap).*

### Memory Quality Guardrail

**The gap:** every retrieved memory chunk is currently trusted equally, whether it's been right 40 times or wrong once.

**The fix:** already specified in full at `PHASE-7-EVALUATION.md` §5 (data owned by Phase 2, formula and dashboard owned by Phase 7) — this entry exists here to state the *policy*, which is the guardrail: a memory entry that trends toward unreliable is **flagged for human review, never silently auto-deleted**, consistent with Phase 2's existing refusal to let the model delete curated files. The score is a ranking signal for retrieval and a review queue for humans, not an autonomous deletion trigger.

*Wired into: Phase 2 (data), Phase 7 (scoring).*

---

## 4. Rollback / Timeline Guardrail — now scoped

The friend's fourth suggestion — "every verified patch automatically creates a Checkpoint → Timeline → Instant Restore" — is now `PHASE-8-TIMELINE.md`: automatic checkpoints on every applied fix plus a manual command, code and memory captured atomically, native git refs, restore-is-never-destructive by construction. It also turned out to be exactly what an earlier, separate set of checkpoint/versioning problems (Git/DB inconsistency, external resources, environment drift, concurrent writers) was preparing for — Phase 8 §5 revisits each by number.

---

## 5. Rating carried over, with one line changed

The friend's self-assessment is fair and worth keeping as the running scorecard rather than re-deriving it:

| Area | Rating |
|---|---|
| Read-only diagnosis | ⭐⭐⭐⭐⭐ |
| Sandbox isolation | ⭐⭐⭐⭐⭐ |
| Human approval | ⭐⭐⭐⭐⭐ |
| Hardline security rules | ⭐⭐⭐⭐⭐ |
| Secret redaction | ⭐⭐⭐⭐⭐ |
| Connector authorization | ⭐⭐⭐⭐⭐ |
| Memory protection | ⭐⭐⭐⭐☆ → **⭐⭐⭐⭐⭐** once §3's Memory Poisoning + Memory Quality guardrails land |
| Automatic rollback | ⭐⭐☆☆☆ → **⭐⭐⭐⭐⭐** once `PHASE-8-TIMELINE.md`'s exit gate is green |
