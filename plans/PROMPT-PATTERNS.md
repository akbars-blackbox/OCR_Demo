# Prompt Patterns — Adapted from Claude Code's Own System Prompts

**Source:** [`Piebald-AI/claude-code-system-prompts`](https://github.com/Piebald-AI/claude-code-system-prompts), MIT licensed. It's a continuously-updated extraction of Claude Code's ~620 internal prompt fragments (system prompts, tool descriptions, subagent prompts) pulled from the shipped CLI. Cloned and read for this project across two passes (2026-08-04 and 2026-08-05, ~35 files total out of ~620), against the version documented as Claude Code v2.1.222.

**Companion file:** `SYSTEM-PROMPTS.md` — the patterns below are documented as "here's the technique and where it came from"; the actual drafted prompt text for each of Omni's agent roles, written using these techniques, lives there.

**What this file is not:** a copy-paste of Claude Code's prompts. None of the excerpts below are used verbatim in our product — they're read for the *technique*, then rewritten for Omni's own tools, schemas, and phase structure. Where a pattern maps to something this plan already specified independently, that's noted as validation rather than presented as new; where it changes something, the change was already applied to the owning phase file and this entry just documents where the idea came from.

Organized by the phase/component each pattern feeds, not by source file — reading this top to bottom follows the plan's own structure, not the source repo's.

---

## 1. Memory file format (→ `PHASE-2-MEMORY.md`)

**Source:** `system-prompt-memory-instructions.md` — Claude Code's own cross-session memory feature (the one behind my own `/remember`-style behavior).

**Their pattern:** one file per fact, YAML frontmatter (`name`, `description`, `metadata.type`), a body that leads with the fact then a `**Why:**`/`**How to apply:**` structure for feedback/project-type entries. Explicit dedup instruction ("check for an existing file that already covers it — update that file rather than creating a duplicate") and an explicit exclusion list for what never gets saved (code structure, git history, anything the repo already records).

**Adapted for Omni:** our `MEMORY.md` and `PROCEDURES.md` are currently single flat files with line-oriented entries, not one-file-per-fact — that's a deliberate difference (Phase 2 §1 rejected the six-layer taxonomy partly to keep the file count small and human-browsable), not an oversight, so this isn't a change to make. What *is* worth adopting: the frontmatter discipline, applied per-*entry* within the flat file rather than per-*file*. A `PROCEDURES.md` entry should carry the same three fields Claude Code puts in frontmatter — a short slug, a one-line description used to decide relevance during retrieval (this is effectively free improvement to `memory_search`'s ranking, since it gives the embedder a clean summary sentence instead of having to infer relevance from the full body), and a type tag. Consider this a refinement for Phase 2's chunker (§5) to apply when it encounters a heading-delimited entry, not a schema rewrite.

**Their exclusion list is worth lifting closer to verbatim** for the model-facing instructions that govern what gets promoted to `MEMORY.md`/`PROCEDURES.md` (Phase 2 §7, Phase 4 §7): *"Don't save what the repo already records (code structure, past fixes, git history) or what only matters to this conversation; if asked to remember one of those, ask what was non-obvious about it and save that instead."* This is a stronger, more specific formulation than anything currently in our consolidation-gate prompts and should be the literal instruction text given to the model during the dreaming sweep.

---

## 2. Consolidation ("dreaming") structure (→ `PHASE-2-MEMORY.md` §7)

**Source:** `agent-prompt-dream-memory-consolidation.md`.

**Their pattern:** a named four-phase structure — **Orient** (list the memory dir, read the index, skim existing files so you improve rather than duplicate) → **Gather recent signal** (read the most recent 1–3 days of session logs; grep transcripts narrowly for specific things you already suspect matter, explicitly *not* exhaustively) → **Consolidate** (merge into existing files rather than creating near-duplicates, convert relative dates to absolute, delete contradicted facts) → **Prune and index** (keep the index under its byte/line cap, demote verbose entries back into topic files, resolve contradictions).

**Adapted for Omni:** our Phase 2 §7 already describes a background sweep with three promotion gates, but doesn't structure it as explicit phases the model walks through — worth doing, because the ordering matters (you can't "consolidate" before you've oriented, and skipping straight to writing without checking existing entries is exactly how `MEMORY.md` degenerates). Concrete instruction to give the dreaming-sweep prompt: *"Orient first — read `MEMORY.md`, `PROCEDURES.md`, and today's/yesterday's daily notes before touching anything. Gather signal narrowly — grep session transcripts for specific terms you already suspect matter; don't read them exhaustively. Consolidate by merging into existing entries, not appending new ones. Prune last — check the budget, demote anything over-verbose back to a daily note."* Their "don't read whole transcripts, grep narrowly" instruction is also a direct, concrete cost-control technique worth adopting verbatim for Phase 2's consolidation cost profile.

---

## 3. Diagnosis verification — three-state verdict (→ `PHASE-3-DIAGNOSIS.md` §7)

**Source:** `agent-prompt-code-review-part-4-three-state-verification-phase.md` and `skill-code-review-phase-2-verify-3-state.md`.

**Their pattern:** every candidate finding gets exactly one independent verifier call, returning `CONFIRMED` (can name the triggering input/state and quote the line), `PLAUSIBLE` (mechanism is real, trigger is uncertain), or `REFUTED` (factually wrong or guarded elsewhere — quote the line that proves it). Refuted candidates are dropped before the human ever sees them.

**Already applied**, not just noted here: `PHASE-3-DIAGNOSIS.md` §7 now carries this as `Diagnosis.evidence[].verdict`, produced by a second, independent-context Sonnet 5 call rather than the primary diagnosis turn agreeing with itself. This is also what makes Phase 7's hallucination-rate metric measurable — the `REFUTED` strip rate *is* the hallucination rate.

---

## 4. Session and branch naming (→ `PHASE-2-MEMORY.md`, `PHASE-4-REPAIR.md` §6)

**Source:** `agent-prompt-session-title-and-branch-generation.md`.

**Their pattern:** a tiny, cheap, single-purpose generator — given a task description, return `{"title": "<≤6 words, sentence case>", "branch": "<≤4 words, kebab-case, prefixed>"}`. Explicit length caps, explicit casing rules, three worked examples in the prompt itself rather than a rule description.

**Already applied:** `PHASE-2-MEMORY.md`'s "Session slug generation" now specifies exactly this shape (`title` + `slug`, Haiku-tier, reused by both the session filename and Phase 4's `omni/fix-<slug>` branch name instead of each generating its own). The one adaptation: their branch prefix is `claude/`; ours is `omni/`, and we generate a `slug` field instead of a full `branch` field since Phase 4 composes the prefix itself (`omni/fix-<slug>`) rather than letting the generator own the whole branch string — keeps one generator reusable for two different naming contexts (a file name has no prefix; a branch name does).

---

## 5. Fix-application scope discipline (→ `PHASE-4-REPAIR.md` §4)

**Source:** `agent-prompt-code-review-part-9-fix-application.md`.

**Their pattern:** when applying findings automatically, fix each one directly *except* skip any finding whose fix would change intended behavior, require changes well outside the reviewed diff, or is judged a false positive — **note the skip rather than arguing with it or forcing it in.**

**Adapted for Omni:** Phase 4 §4 already has a mechanical scope guard (reject patches over 3 files / 60 lines without opt-in) — that's an outer bound. This pattern is the *inner* discipline the prompt itself should carry, one level before the mechanical check ever fires: when the model discovers mid-patch that a proper fix would need to touch code outside the diagnosed root cause, the instruction should be to **stop, note what's out of scope, and let the mechanical guard or the human decide** — not to quietly widen the patch to "do it properly." Add to Phase 4's patch-generation prompt (§4): *"If fixing this correctly requires changes beyond the diagnosed root cause, make the minimal fix for the diagnosed issue and note what's out of scope in your response — don't expand the patch to cover it."*

---

## 6. Worktree isolation, enforced not assumed (→ `PHASE-4-REPAIR.md` §2)

**Source:** `system-prompt-background-worktree-isolation-guidance.md`.

**Their pattern:** *"file edits in the shared checkout are rejected until you isolate"* — worktree isolation isn't a suggestion the model follows, it's a check the write tool itself performs and fails on if unmet.

**Already applied:** `PHASE-4-REPAIR.md` §2a now specifies that `applyPatch`/`write` resolve their target path and assert it's inside the active `Sandbox.path`, rejecting otherwise — the same enforce-don't-assume move, applied to our worktree instead of Claude Code's.

---

## 7. Daemon diagnostics (→ `PHASE-6-INTEGRATION.md` §9)

**Source:** `skill-stuck-background-daemon-diagnostics.md` (the background-daemon section of Claude Code's own `/stuck` troubleshooting skill).

**Their pattern:** four concrete artifacts a stuck background daemon should expose for diagnosis — a lock file (pid + start time), a status file (heartbeat, active work), a log, and a worker roster (which job is running where).

**Already applied:** `PHASE-6-INTEGRATION.md` §9 now names the same four artifacts for our connector daemon (`daemon.lock`, `daemon.status.json`, a log, a worker roster keyed by connector) instead of the vague "needs a restart/monitoring story" it had before.

---

## 8. Read-only role framing (→ `PHASE-3-DIAGNOSIS.md` §4, tool-surface prompt)

**Source:** `agent-prompt-explore.md` — the system prompt for Claude Code's own read-only research subagent.

**Their pattern:** an explicit, banner-style prohibition list at the top of the prompt ("STRICTLY PROHIBITED from: creating files, modifying files, deleting files...") rather than relying on the absence of write tools alone to communicate the role. Also: explicit instruction to parallelize read-only tool calls for speed, since there's no ordering dependency between independent searches.

**Adapted for Omni:** Phase 3's diagnosis tier already has no write tools — that's the real enforcement — but the *prompt* currently doesn't state the constraint explicitly, which this pattern argues is worth doing anyway: a model reasoning about "what would I need to do to verify this" benefits from being told up front it's in a diagnose-only role, rather than discovering it by a tool call failing. Add a short banner to Phase 3's Tier 2 system prompt: *"You are diagnosing, not fixing. You have no tools that modify files, run destructive commands, or touch the real working tree — repair happens in a later phase, after human approval."* Combine with their parallelization instruction: Phase 3's tool surface (`read_file`, `grep`, `git_log`, `memory_search`) has no ordering dependency between calls investigating different hypotheses — instruct the model to fire independent searches in parallel rather than sequentially, which is a real latency (and, since Sonnet 5 is billed per-turn overhead as well as tokens, mild cost) win.

---

## 9. Bash tool descriptions (→ `PHASE-1-SENSING.md` terminal capture, `PHASE-3-DIAGNOSIS.md` §4)

**Source:** `agent-prompt-bash-command-description-writer.md` and `tool-description-bash-prefer-dedicated-tools.md`.

**Their pattern:** command descriptions in active voice, no hedge words like "complex" or "risky," 5–10 words for simple commands, more context only for commands that are hard to parse at a glance. Separately: an explicit instruction to prefer a dedicated tool (grep, read, glob) over shelling out, "unless explicitly instructed or after you've verified a dedicated tool can't do it."

**Already validated, not new:** Phase 3 §4's `run_readonly_command` design ("allowlist, not blocklist... this is model output") already independently followed the prefer-dedicated-tools principle — this is confirmation the instinct was right, plus concrete wording worth reusing verbatim for two places: (1) Phase 1's terminal-capture `context.command` field, when surfaced in the UI, should describe what the captured command did using this exact style guide rather than showing the raw shell string; (2) `run_readonly_command`'s tool description itself should carry the "prefer a dedicated tool" instruction explicitly, not just be enforced by which commands are allowlisted.

---

## 10. Structured-output-once discipline (→ `PHASE-3-DIAGNOSIS.md` §7)

**Source:** `agent-prompt-code-review-part-10-reportfindings-output-format.md` — the instructions behind the `ReportFindings` tool.

**Their pattern:** call the structured-output tool exactly once with the full result; explicitly forbidden to *also* print the findings as prose afterward. A capped, severity-ranked list, with both a `short_summary` (≤60 chars, the bare claim, no rationale) and a fuller `summary`/`failure_scenario` — the short form exists specifically for compact UI rendering, the long form for the detail view.

**Adapted for Omni:** Phase 3's `Diagnosis` structured output (via `client.messages.parse()`) already avoids the "also printed as prose" trap by construction — structured outputs don't leave room for a parallel prose answer the way a tool call does. Worth borrowing regardless: a `shortExplanation` field (≤60 chars) alongside the existing `rootCause.explanation`, so the Diagnosis panel (Phase 3 §10) can show a compact one-line summary in the tree view / notification and the full explanation only in the expanded panel — currently the schema only has the long form, which means the tree view either truncates awkwardly or waits for the full text.

---

## 11. Memory extraction cost discipline (→ `PHASE-2-MEMORY.md` §4)

**Source:** `system-reminder-memory-extraction-turn-budget.md` and `system-reminder-memory-extraction-tool-constraints.md`.

**Their pattern:** two related cost controls for a memory-writing subagent. First, batch discipline — since their edit tool requires a prior read of the same file, the efficient sequence is "turn 1: all reads in parallel; turn 2: all writes in parallel," never interleaved across turns. Second, a deliberately narrow toolset for the extraction job specifically — read/grep/glob, read-only shell, and edit/write/delete *scoped to the memory directory only* — MCP, sub-agent spawning, and general shell are denied outright, not just discouraged.

**Adapted for Omni:** both apply directly to Phase 2's memory-tool handlers (§4) and the consolidation sweep (§7). The batching instruction — *"issue every `memory` tool read you might need first, in parallel; then issue every write, in parallel; don't interleave"* — is a concrete latency/cost reduction worth adding to the consolidation prompt verbatim. The scoped-toolset pattern validates something Phase 2 already does structurally (path validation confines every memory-tool operation to `.omni/`, §4's security requirement) but suggests going one step further: the consolidation sweep's *own* tool access (not just the memory tool's path validation) should be limited to read/grep/glob over `.omni/` plus the memory tool itself — no `run_readonly_command`, no `git_log`, nothing from Phase 3's broader diagnosis toolset. The dreaming sweep's job is to read what's already on disk and reorganize it, not to go investigate the codebase — giving it a narrower toolset than diagnosis is a correctness constraint, not just a safety one.

---

## 12. Memory persistence scope (→ validates `PLAN-00-OVERVIEW.md` §4, `PHASE-2-MEMORY.md` §2)

**Source:** `system-prompt-memory-persistence-scope.md`.

**Their pattern, in full:** *"Memory is one of several persistence mechanisms available to you... the distinction is often that memory can be recalled in future conversations and should not be used for persisting information that is only useful within the scope of the current conversation."*

**Validation, not a change:** this is exactly the distinction Phase 2's layout already draws between `MEMORY.md`/`PROCEDURES.md` (cross-session, curated) and `memory/<today>.md` (this session's working notes, not promoted unless it survives the consolidation gates). No action needed — cited here because it's a clean one-sentence articulation of a design choice this plan made independently, worth keeping in mind as the litmus test whenever a new candidate-for-memory question comes up: *would this be useful to a session that hasn't happened yet, or only to finishing this one?*

---

## 14. Multi-angle bug-finding (→ `PHASE-3-DIAGNOSIS.md` §3)

**Source:** `agent-prompt-code-review-part-1-base-finder-angles.md` plus the individual angle skills (`skill-code-review-angle-b-removed-behavior-auditor.md` through `-e-wrapper-proxy-correctness.md`), and the effort-mode prompts (`agent-prompt-code-review-part-2-low-effort-mode.md`, `-part-7-high-effort-mode.md`).

**Their pattern:** code review doesn't run one general "find bugs" pass — it runs several independent, narrowly-scoped **finder angles** in the same turn, each asking a different specific question of the same diff (line-by-line scan; what behavior did each deleted/rewritten line guarantee, and is it still guaranteed; trace each changed function to its callers; scan for the diff language's classic pitfalls; for wrapper/proxy types, does every method forward faithfully). Effort level controls how many angles run and how many candidates each surfaces — low effort is one linear pass with no verification; high effort is eight angles with a recall-biased verify phase.

**Already applied**, most consequentially of everything in this file: `PHASE-3-DIAGNOSIS.md` §3 now runs the equivalent for diagnosis instead of review — symptom-local, recently-changed, cross-file, and language-pitfall angles, gated by effort exactly the way the source calibrates angle count to effort. The language-pitfall angle carries a checklist trimmed to just JS/TS + Python (the source's example list also covers Go and raw SQL, which are outside our locked target scope — see `PLAN-00-OVERVIEW.md` §2). This is the single highest-leverage idea in the whole repo for us: a debugging tool's core value proposition *is* root-cause recall, and this is a battle-tested technique for improving exactly that metric.

---

## 15. Gap sweep (→ `PHASE-3-DIAGNOSIS.md` §3)

**Source:** `skill-code-review-phase-3-sweep-for-gaps.md` — the final pass in Claude Code's review pipeline, run by "a fresh reviewer who has the verified list," instructed to find only what's missing, not re-confirm what's already there.

**Already applied:** Phase 3's `high`/`xhigh` effort path now runs this after a candidate root cause exists — anchoring-on-the-first-hypothesis is a real failure mode in diagnosis exactly as it is in review, and a cheap, narrowly-scoped final pass is a proportionate fix.

---

## 16. AskUserQuestion escape hatch (→ `PHASE-3-DIAGNOSIS.md` §3, §7)

**Source:** `tool-description-askuserquestion.md` and `tool-description-askuserquestion-decision-guidance.md` — *"reserve for decisions where the answer changes what you do next — not for choices with a conventional default or facts you can verify yourself."*

**Already applied:** this closed a real, previously-unnoticed gap — nothing in the original Phase 3 design gave the diagnosis engine a way to say "I genuinely can't tell without asking" rather than forcing a confident single answer on a coin-flip case. `Diagnosis.clarifyingQuestion` is the adapted field, with the same restraint the source insists on: it's for genuine ambiguity only ("is this endpoint supposed to require auth?"), never a substitute for investigation the tools could have done. Phase 3's exit gate now includes a restraint test — the fixture corpus is unambiguous by construction, so the field should fire zero times against it; if it does, the bar is miscalibrated.

---

## 17. Compaction summary structure (→ `PHASE-2-MEMORY.md` §8)

**Source:** `system-prompt-context-compaction-summary.md`.

**Their pattern:** a named five-part structure for what a compaction summary must preserve — Task Overview, Current State, Important Discoveries (including what was tried and didn't work), Next Steps, Context to Preserve — wrapped in `<summary>` tags.

**Already applied:** adapted directly to the diagnosis domain (Incident Overview / Current State / Discoveries / Next Steps / Context to Preserve), with one simplification — "Discoveries" doesn't need to restate `Diagnosis.ruledOut`, it can just reference it, since that field already exists and duplicating it into prose would be exactly the kind of redundant persistence Phase 2 §12 warns against elsewhere.

---

## 18. Memory relevance calibration (→ `PHASE-3-DIAGNOSIS.md` §2)

**Source:** `agent-prompt-determine-which-memory-files-to-attach.md` — *"a profile saying 'works on DB performance' is NOT relevant to a question that merely contains the word 'performance' unless the question is actually about that DB work. Match on what the question IS ABOUT, not on surface keyword overlap."*

**Already applied:** folded into Tier 1's triage instructions as the calibration rule for evaluating `memory_search` hits before they reach Tier 2 — cheap to state, and it directly guards against the failure mode where `USER.md`/`MEMORY.md` context gets padded with shallow-keyword-matched noise that then has to be paid for (tokens) and reasoned past (attention) by Sonnet 5.

---

## 19. Tool description style (→ Phase 1/3/4's own tool definitions)

**Source:** `tool-description-readfile.md`, `tool-description-grep.md`, `tool-description-edit.md`, `tool-description-write.md`, `tool-description-glob.md` — Claude Code's actual production tool descriptions.

**Pattern worth naming explicitly, since it's implicit across all five:** short, imperative, front-loaded with the one-line capability statement, then a flat "Usage:" bullet list of hard constraints — never a paragraph of prose justifying *why* a constraint exists inline (the why belongs in this plan's docs, not in the tool description the model reads on every turn and pays tokens for). Two specific constraints worth lifting near-verbatim into our own tool definitions (Phase 3 §4, Phase 4 §4):
- Grep's *"ALWAYS use Grep for search tasks. NEVER invoke `grep`/`rg` as a Bash command"* — directly reusable as-is for our `grep` tool vs. `run_readonly_command`, reinforcing the existing prefer-dedicated-tools guidance (`PROMPT-PATTERNS.md` §9) with an explicit NEVER rather than just a preference.
- Edit's *"ALWAYS prefer editing existing files... NEVER write new files unless explicitly required"* — directly applicable to Phase 4's patch-generation tool description, alongside the existing scope-discipline instruction (`PROMPT-PATTERNS.md` §5).

The actual drafted tool descriptions for Omni's tools, written in this style, are in `SYSTEM-PROMPTS.md` §5 — this entry documents where the style came from; that file has the text itself.

---

## 21. Away-summary recap (→ `PHASE-9-CONVERSATION.md` §5)

**Source:** `agent-prompt-away-summary-generation.md` — *"The user stepped away and is coming back. Recap in under 40 words, 1-2 plain sentences, no markdown. Lead with the overall goal and current task, then the one next action. Skip root-cause narrative, fix internals, secondary to-dos, and em-dash tangents."*

**Already applied:** this is the exact shape Phase 9's status recap needed and didn't have a template for — used verbatim in spirit (word cap, lead with goal+task+next-action, explicitly skip the internals) for "what's Omni been doing while VS Code was closed."

---

## 22. Restraint about persistent status UI (→ `PHASE-9-CONVERSATION.md` §5)

**Source:** `tool-description-todowrite.md`'s "When NOT to Use This Tool" section — skip it for a single trivial task, a purely conversational exchange, anything completable in under 3 steps.

**Adapted for Omni:** the friend's original chat spec wanted a permanent, always-visible six-section status panel. This pattern is the argument against that: most interactions with the chat are a single grounded question, not an active multi-stage repair — showing heavy machinery status for a trivial exchange is exactly the over-organizing-the-simple-case Claude Code's own tool guidance warns against. Phase 9 §5's "status line only when an engine is actually running" is this restraint applied to a UI element instead of a tool-use decision.

---

## 23. Coordinator/worker fan-out — read and deliberately not adopted (→ `PHASE-9-CONVERSATION.md` §6)

**Source:** `agent-prompt-coordinator-worker-instructions.md`, `tool-description-tasklist-teammate-workflow.md` — Claude Code's pattern for a coordinator dividing work across parallel subagent workers, each claiming tasks, reporting back a structured one-sentence summary the coordinator relays to the user.

**Why it doesn't apply here, stated rather than silently skipped:** this exists for genuinely parallel, divisible work — many independent subtasks, multiple workers. Omni runs one diagnosis per incident; there's no fan-out to coordinate. The one piece worth keeping despite not adopting the pattern wholesale: their discipline that a worker's report to the coordinator should be a specific, structured one-sentence summary ("Added Redis cache implementation. Tests pass, typecheck clean. Committed abc123." — not "I looked at files X, Y, and Z") is exactly the shape Phase 9's control-request handler should use when relaying what an underlying engine did back into the chat.

---

## 24. What we deliberately didn't adopt

**The full autonomous-agent security classifier** (`agent-prompt-security-monitor-for-autonomous-agent-actions-*.md`) — an LLM reviewing every action against HARD/SOFT block rules with a rich consent model. Covered in `GUARDRAILS.md` §2: the two-tier HARD/SOFT naming is borrowed, the classifier itself isn't built, because our danger space is already much smaller by construction (no write tools until Phase 4, writes only ever land in a disposable worktree) — capability restriction plus a human gate gets the same safety property more cheaply and more auditably at our scale.

**Plan-mode multi-phase scaffolding** (`agent-prompt-plan-mode-enhanced.md`, the various `system-reminder-plan-mode-*.md` files) — Claude Code's plan mode is a five-phase interactive design/approval workflow for *arbitrary* coding tasks. Phase 4's propose→verify→approve loop already is a domain-specific version of the same idea (design a fix, verify it, get approval before it ships) — building a second, more general planning layer on top would be redundant scope for a product this narrowly scoped, not a gap.

**Skills/agentskills.io-style pluggable capability packages** — mentioned in the Hermes Agent research two turns ago too, and rejected there for the same reason it's rejected here: real for a general-purpose agent platform, premature for a product whose entire tool surface is currently ~10 fixed tools across two phases.
