# Omniscient Debugger — Master Plan (Overview)

> Working title. See Phase 5 for naming/positioning.

**One line:** A VS Code extension that watches your project break, reasons about *why* using persistent file-based memory of every past failure, and hands you a diff it already proved works.

---

## 1. The wedge (why this is not a toy)

The 2026 problem is not "AI can't write code." It's that AI writes far more code than anyone reads, and **nobody on the team holds the causal history of the system anymore.** Every debugging session's findings evaporate when the context window closes.

So the product is not "an AI that debugs." It is:

> **An agent whose memory of your codebase's failures outlives every individual session, developer, and model version — stored as human-readable, git-diffable Markdown you own.**

The debugging is the *use case*. The memory substrate is the *moat*. Phase 2 is therefore the most important phase in this plan, not Phase 3.

### Why a competitor can't trivially copy this
- Copilot/Cursor/Claude Code all have session or project memory, but it's opaque, vendor-owned, and not portable.
- Ours is plain Markdown on disk. It survives the vendor, the model, the IDE, and the employee. That is a genuinely different product claim, and it's the one to lead with.

Phase 6 extends this argument rather than diluting it: Slack threads and PR comments already hold most of a codebase's actual causal history, and today it evaporates the same way a debugging session does. Piping that into the same file-based memory — not a separate "integrations" feature — is more raw material for the thing a vendor-owned competitor can't copy.

### Honest weaknesses to acknowledge, not hide
- "AI sees your screen" is **no longer a differentiator** — screenshot-pasting is table stakes. Don't pitch it as the innovation.
- The often-quoted "developers spend 50% of time debugging" traces to a 2013 Cambridge/Undo study. Use it as color, never as a load-bearing stat on a slide.
- Retrieval quality on a cold repo will be mediocre for the first ~2 weeks of use. Design onboarding around this (Phase 5, §4).

---

## 2. Locked decisions

| Decision | Choice | Consequence |
|---|---|---|
| Surface | VS Code extension + integrated terminal | No OS-level screen capture. No DPI/permission hell. Real distribution channel (Marketplace). |
| Runtime | **All TypeScript, single process** in the extension host | One build, one `.vsix`, no IPC layer. `better-sqlite3` for the index. |
| Target projects | **JS/TS + Python** | Two verification adapters: vitest/jest/playwright, and pytest. Agent itself needs no Python runtime. |
| Memory | **OpenClaw file layout + Anthropic memory tool** | Files are the source of truth; the model mutates them through `memory_20250818`. We build the layout, budgets, retrieval, and consolidation; the API handles the tool loop. |
| Fix policy | **Propose → verify → human approves → apply** | Nothing writes to the user's working tree without a click. This is the enterprise-sellable posture. |
| Isolation | **Git worktree in temp dir** | No Docker dependency. Agent gets a disposable real checkout. The sandbox *is* the security boundary (Phase 4 §2b) — no per-action confirmation inside it, all approval friction concentrated at the Apply step. A hand-maintained, code-enforced hardline blocklist (Phase 3 §4) sits beneath every allowlist and survives every future permissive mode. |
| Integration | **GitHub PR + Slack connectors, in-process with core (Phase 6)** | Multi-channel memory input without a second runtime or a second write-approval model. |
| Models | `claude-sonnet-5` workhorse + `claude-haiku-4-5` triage | Tight budget. Cost control is an explicit engineering constraint, not an afterthought. |

### The one architectural rule
**The core (`packages/core`) must not import `vscode`.** The extension is a thin adapter over it. This is what makes a future CLI, JetBrains plugin, or CI mode a week of work instead of a rewrite — and it's why Phase 5's startup path is credible.

---

## 3. Model & cost strategy

Verified against the current Claude API surface (August 2026):

| Model | ID | Context | Price /MTok in-out | Cache min |
|---|---|---|---|---|
| Workhorse | `claude-sonnet-5` | 1M | $3 / $15 (intro $2 / $10 through 2026-08-31) | 1024 tok |
| Triage | `claude-haiku-4-5` | 200K | $1 / $5 | 4096 tok |

**Sonnet 5 specifics that shape the code:**
- Adaptive thinking is **on by default** when `thinking` is omitted. `max_tokens` caps thinking *plus* text — size it generously or responses truncate.
- `thinking.display` defaults to `"omitted"`. Set `"summarized"` explicitly wherever we stream reasoning to the user.
- `temperature` / `top_p` / `top_k` and `budget_tokens` are **rejected (400)**. Steer with prompts and `output_config.effort`.
- Assistant prefills are **rejected (400)**. Use `output_config.format` (structured outputs) instead.
- New tokenizer: ~30% more tokens than Sonnet 4.6 for the same text. Never reuse old token estimates — always `count_tokens`.
- High-res vision to 2576px long edge, up to ~4784 tokens/image. **Downsample screenshots to 1080p by default** — image tokens are the single easiest way to blow the budget.
- Does **not** support mid-conversation system messages. Operator context goes in a user turn.

**Cost controls that are non-negotiable (enforced by tests in Phase 3):**
1. **Haiku-first triage.** Every incident is classified by Haiku 4.5 before Sonnet 5 is allowed to see it. Known-signature incidents resolve from memory with zero Sonnet calls.
2. **Prompt cache discipline.** Frozen system prefix, deterministically-ordered tool list, all volatile content after the last breakpoint. Target ≥70% `cache_read_input_tokens` on multi-step sessions.
3. **Effort ladder.** Default `medium`; escalate to `high`/`xhigh` only after a failed verification cycle. Do not default to `xhigh`.
4. **Task budgets.** `output_config.task_budget` (beta `task-budgets-2026-03-13`, min 20 000 tokens) on every repair loop so the model paces itself instead of being guillotined by `max_tokens`.
5. **Context editing + compaction.** `clear_tool_uses_20250919` for stale tool results; `compact_20260112` for long sessions.

Budget target: **< $0.15 per diagnosed-and-verified incident** at steady state, measured in Phase 3's exit gate.

---

## 4. Memory architecture (summary — full spec in Phase 2)

Mirrors OpenClaw's *actual* design, not the six-layer taxonomy that circulates in AI-written summaries. That taxonomy is a fabrication; this is the real shape:

```
<workspace>/.omni/
├── MEMORY.md                    curated durable facts; bootstrap-budget capped
├── USER.md                      stable preferences as dated directives
├── DREAMS.md                    consolidation sweep output, for human review
├── memory/
│   └── YYYY-MM-DD.md            daily working notes (today + yesterday auto-load)
├── sessions/
│   └── YYYY-MM-DD-<slug>.md     full incident transcripts
└── index.sqlite                 FTS5 + vectors — derived, never authoritative
```

Four principles carried over verbatim:

1. **Files are the source of truth. The index is disposable and rebuildable.**
2. **Progressive disclosure.** Only `MEMORY.md`, `USER.md`, today's and yesterday's daily notes are injected into the bootstrap prompt. Everything else is indexed and reached via `memory_search`.
3. **Oversized `MEMORY.md` is truncated *into context*, never on disk.** Truncation is a signal to redistribute, not data loss.
4. **Pre-compaction flush.** Before history is compacted, a silent turn tells the model to write anything durable to disk. It answers `NO_REPLY` if nothing matters.

Alongside `MEMORY.md`'s declarative facts, a fifth file, `PROCEDURES.md`, holds generalized *fix strategies* — populated only by Phase 4's repair loop, only when the same strategy has succeeded across ≥2 genuinely distinct bugs. It's a second content type inside the same curated tier, not a third lifetime tier — full reasoning in Phase 2 §2a.

Retrieval: hybrid weighted fusion, **vector 0.70 / BM25 0.30**, BM25 ranks normalized to [0,1]. Chunking is line-aware at ~400 tokens with 80-token overlap; every chunk carries a SHA-256 for dedupe, and the chunk ID encodes the embedding model version so a model upgrade auto-invalidates affected chunks.

Consolidation ("dreaming"): a background sweep scores short-term candidates and promotes only those passing **score, recall-frequency, and query-diversity** gates into `MEMORY.md`. Everything else stays in daily notes. This is what stops `MEMORY.md` from becoming a landfill.

Inherited limitations, planned for rather than discovered later:
- Index growth ~500 MB/year → Phase 5 adds compaction + retention policy.
- Embedding-model drift forces reindex → chunk IDs version-encoded from day one.
- Per-chunk embedding misses cross-file concepts → mitigated by heading-aware chunking, not solved.
- SQLite FTS5 has no fuzzy matching → the vector half covers typo tolerance.

---

## 5. Phase map

Each phase has a hard exit gate. **Do not start phase N+1 until phase N's gate is green**, since each gate is what makes the next phase's assumptions safe.

| Phase | File | Delivers | Gate |
|---|---|---|---|
| 1 | `PHASE-1-SENSING.md` | Extension skeleton + signal capture → normalized `Incident` | Reproducible capture of a real crash, tests green |
| 2 | `PHASE-2-MEMORY.md` | The memory substrate + hybrid retrieval + memory tool | Golden-set retrieval benchmark passes; budgets and path-safety proven |
| 3 | `PHASE-3-DIAGNOSIS.md` | Agent loop, tool surface, model routing, vision, cost controls | ≥70% root-cause accuracy on seeded-bug suite under $0.15/incident |
| 4 | `PHASE-4-REPAIR.md` | Worktree sandbox, patch/verify loop, diff review UI, consolidation | ≥50% verified auto-fix rate; zero writes to user worktree, proven |
| 5 | `PHASE-5-PRODUCT.md` | Privacy, packaging, telemetry, eval harness, distribution | Clean install on a fresh machine; published; demo script rehearsed |
| 6 | `PHASE-6-INTEGRATION.md` | Slack + GitHub PR + meeting-transcript connectors feeding the same `Incident`/memory pipeline | Real Slack thread cited as evidence in a real PR fix; zero unauthorized writes; zero duplicate actions on retried events |
| 7 | `PHASE-7-EVALUATION.md` | Continuous per-subsystem + end-to-end evaluation, procedural-memory and memory-quality scoring, regression gating | Every other phase's exit-gate numbers running live in CI, not just passed once |
| 8 | `PHASE-8-TIMELINE.md` | Automatic + manual checkpoints (code + memory, atomic, git-native, local-only), non-destructive restore | Restore round-trips exactly; restoring is never destructive by construction |
| 9 | `PHASE-9-CONVERSATION.md` | A thin conversational surface dispatching into engines that already exist — no new engine, no new bypass | Every action the chat can trigger is the same proposal-generating call the existing UI already gates; zero new mutation paths |

See also: `GUARDRAILS.md` — not a build phase (guardrails are load-bearing *inside* phases 1–6, not bolted on after), but a cross-cutting index of every safety mechanism plus the ones that didn't fit one phase alone. `PROMPT-PATTERNS.md` — adapted prompting techniques for this project's own internal system prompts, and where each one came from. `SYSTEM-PROMPTS.md` — the actual drafted prompt text for every Omni agent role, written using those techniques.

Phases 1–2 are independent of each other after the first day and can be parallelized if you ever add a second person. Phases 3–4 are strictly sequential. Phase 5 (packaging/distribution) and Phase 6 (integrations) both depend only on Phase 4 being green and can run in parallel with each other. Phase 7's harness skeleton can be scaffolded alongside Phase 5/6, but each of its metrics only becomes measurable once the phase it evaluates is green — it's the last phase to reach its exit gate even though its scaffolding starts early.

---

## 6. Repository layout (target)

```
Agent_OCR/
├── packages/
│   ├── core/          # NO vscode import. Agent, memory, adapters, sandbox.
│   │   ├── src/memory/        Phase 2
│   │   ├── src/agent/         Phase 3
│   │   ├── src/repair/        Phase 4
│   │   └── src/adapters/      Phase 1 + 4 (js-ts, python)
│   ├── extension/     # VS Code host. Capture, UI, commands, settings.
│   ├── daemon/        # Long-running host for Phase 6 connectors. Also no vscode import.
│   └── evals/         # Seeded-bug corpus + benchmark runner (Phase 3+)
├── plans/             # These files.
└── fixtures/          # Deliberately broken sample repos
```

---

## 7. Defaults I've assumed (override anytime)

- `.omni/` is **git-ignored by default**, with an explicit opt-in command to commit and share team memory. Shipping it committed-by-default would leak secrets on day one.
- Redaction pass strips anything matching common secret patterns before it is written to memory or sent to the API.
- API key lives in VS Code `SecretStorage`, never in settings JSON.
- Telemetry is opt-in, local-first, and off by default.
- Embeddings: start with a **local** embedding model so retrieval costs nothing per query; the Anthropic path stays available behind an interface.

---

## 8. Start here

Read `PHASE-1-SENSING.md`. Do not read ahead — each phase file restates the context it needs.
