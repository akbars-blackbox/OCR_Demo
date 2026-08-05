# Phase 3 — The Diagnosis Engine

**Goal:** Turn an `Incident` plus memory into a cited, confidence-scored root-cause `Diagnosis` — under a hard cost ceiling. Still no code modification.

**Prerequisite:** Phases 1 and 2 gates green.

---

## 1. Scope

**In** — agent loop, tool surface, model routing, prompt-cache architecture, vision, structured output, cost instrumentation, benchmark harness.

**Out** — writing files, running fixes, the worktree sandbox (all Phase 4).

The separation is deliberate: a diagnosis engine you can benchmark in isolation is one you can actually improve. If diagnosis and repair land together, you'll never know which one is failing.

---

## 2. Model routing — the cost architecture

Three tiers. Every incident enters at tier 0 and is promoted only when necessary.

| Tier | Model | Job | Typical cost |
|---|---|---|---|
| 0 | *(none)* | Fingerprint exact-match against memory | $0 |
| 1 | `claude-haiku-4-5` | Triage: classify, decide if tier 2 is warranted, draft search queries | ~$0.002 |
| 2 | `claude-sonnet-5` | Full agentic diagnosis with tools | ~$0.05–0.12 |

**Tier 0** is the fingerprint fast path from Phase 2. A known bug returns its prior resolution instantly, free. Instrument this hit rate — as memory matures it should climb, and that curve *is* the product demo.

**Tier 1** (Haiku 4.5, 200K context, $1/$5) does four cheap jobs: classify severity/kind, generate 3–5 memory search queries, decide whether the incident is self-evident (a typo'd import doesn't need Sonnet), and run one `memory_search` against `PROCEDURES.md` (Phase 2 §2a) using the incident's kind and normalized message. When evaluating hits, match on what the incident is actually about, not surface overlap — adapted from Claude Code's own memory-relevance calibration (`PROMPT-PATTERNS.md` §18): a `USER.md` entry about "prefers functional components" is not relevant to a `TypeError` just because both mention React; be conservative, and when genuinely unsure whether a hit is useful, leave it out rather than pad the Tier 2 context with noise. A confident hit is passed into Tier 2 as a hint, not a conclusion — Sonnet 5 still has to verify it applies to this specific occurrence. Note Haiku 4.5's prompt-cache minimum is **4096 tokens** — its system prompt must clear that bar to cache at all, otherwise you're paying full price on every triage. Phase 6 reuses this exact tier to pre-filter Slack messages before an `Incident` even exists — do not build a second classifier for connector input.

**Tier 2** (Sonnet 5, 1M context, $3/$15, intro $2/$10 through 2026-08-31) runs the real loop.

---

## 3. Agent loop

Use the SDK tool runner rather than hand-rolling:

```ts
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
const runner = client.beta.messages.toolRunner({ model: "claude-sonnet-5", ... });
for await (const message of runner) { /* observe, gate, resume */ }
```

The runner is not a black box — each iteration yields the assistant message *before* tools execute, which is where approval gating, logging, and result modification belong. Do not drop to a manual loop for those.

**One trap:** the runner does **not** auto-resume `pause_turn`. A long server-tool turn can stop with `stop_reason: "pause_turn"`, and the runner exits silently with a truncated answer — no error, no warning. Check `stop_reason` every iteration and resume by pushing the paused assistant turn back:

```ts
if (message.stop_reason === "pause_turn") {
  runner.pushMessages({ role: "assistant", content: message.content });
}
```

Cap resumes (5) so a pathological turn can't loop forever.

**Cost guardrail — tool-call circuit breaker (`GUARDRAILS.md` §3):** independent of the resume cap above and the per-incident dollar ceiling (Phase 5 §3), cap total tool calls within a single diagnosis session at 25 (configurable). This catches a runaway loop *before* it burns through budget, rather than waiting for the coarser, later dollar ceiling to trip. Hitting it aborts cleanly with whatever partial diagnosis exists, flagged "exceeded tool-call budget" — not a crash, not a silent partial result presented as complete.

### Why not ReAct

Worth stating once for anyone reading this plan cold: we are not implementing ReAct-style prompting (the model emitting literal `Thought: / Action: / Observation:` text that a regex parses). That pattern exists because pre-2023 models had no native tool-calling — you had to fake it in the prompt. Claude's `tools` API is a strict successor: the model emits an actual typed `tool_use` content block matching the declared `input_schema`, not a string to parse, so a malformed call is rejected by the schema rather than breaking a hand-written parser. OpenAI's `tools`/`tool_calls` interface is the same shape under different field names (`function.arguments` is a JSON string you parse; Anthropic's `input` arrives already parsed) — not an architecturally different paradigm, just different wire conventions. What plays ReAct's "Thought" role here is `thinking: {type: "adaptive"}` (already in this section's request config) — a first-class reasoning trace between tool calls, not prompt-engineered text.

### Request configuration

```ts
{
  model: "claude-sonnet-5",
  max_tokens: 32000,                      // caps thinking + text together
  thinking: { type: "adaptive", display: "summarized" },
  output_config: { effort: "medium" },    // escalate on retry, don't start high
  tools: [...],                           // deterministic order — cache depends on it
}
```

- `thinking.display` defaults to `"omitted"`. Set `"summarized"` explicitly so the reasoning panel isn't a blank pause.
- **Never** send `temperature` / `top_p` / `top_k` / `budget_tokens` — all 400 on Sonnet 5.
- **Never** use an assistant prefill — 400 on Sonnet 5. Use structured outputs instead.
- Adaptive thinking is on by default when `thinking` is omitted. `max_tokens` bounds thinking *and* output, so a tight value truncates mid-answer.

### Effort ladder
Start `medium`. Escalate to `high` only after a failed verification cycle (Phase 4), `xhigh` only on explicit user request. Sonnet 5 respects effort strictly at the low end — if you see shallow reasoning on genuinely hard bugs, **raise effort rather than adding prose that begs it to think harder.**

### Multi-angle investigation, calibrated by effort

A single linear investigation ("read the stack trace, read the file, guess") misses bugs that a second, differently-framed look would catch — adapted from Claude Code's own code-review technique of running several independent, narrowly-defined "finder angles" rather than one general "find bugs" pass (`PROMPT-PATTERNS.md` §14). Applied to diagnosis instead of review, each angle is a different *question* to ask about the same incident, not a different tool:

| Angle | Question | Most useful when |
|---|---|---|
| **Symptom-local** | What does the stack trace / error message directly implicate? | Always — the default starting point |
| **Recently-changed** | Does `context.recentlyEditedFiles` (Phase 1) touch this area — and if so, what behavior did the prior version guarantee that the new one might not? | Fingerprint is new (no fast-path memory hit) and recent edits exist |
| **Cross-file** | Who calls the implicated function, and did the diff/recent change break a call-site assumption (new precondition, changed return shape, new exception)? | The error surfaces several frames away from where the actual defect is |
| **Language-pitfall** | Does this match a known JS/TS or Python trap? See the checklist below. | Effort ≥ `high`, or the symptom-local angle found nothing convincing |

Effort controls how many angles run, mirroring Claude Code's own effort-to-angle-count calibration: at `medium`, run symptom-local plus whichever one of recently-changed/cross-file applies; at `high`/`xhigh`, run all four, plus the gap-sweep below. Don't run all four at `medium` by default — most incidents resolve from the first two, and running the full set on every incident is the direct path to blowing the cost budget in `PLAN-00-OVERVIEW.md` §3.

**Language-pitfall checklist** (JS/TS + Python only — this list is deliberately narrower than a general-purpose one, trimmed to our locked target scope):
- JS/TS: falsy-zero checks (`if (count)` where `0` is valid), `==` coercion, closure-captured loop variable, missing `await` (a silently-unresolved promise), stale closures in `useEffect`/`useCallback`, array/object literal identity changing every render.
- Python: mutable default arguments, late-binding closures in loops, timezone-naive vs. timezone-aware datetime comparison, `is` vs `==` on non-singleton values, dict mutation during iteration.
- Both: off-by-one, error swallowed in a catch/except that should propagate, wrong-variable copy-paste.

### Gap sweep (`high`/`xhigh` effort only)

One more pass, after a candidate root cause exists: *"Re-read the incident and the implicated code looking only for a plausible alternative root cause not yet considered — do not re-confirm what's already found."* Adapted from Claude Code's own final review sweep (`PROMPT-PATTERNS.md` §15), which exists because the first pass anchoring on one hypothesis is a real failure mode, not a hypothetical one. If the sweep finds a genuine alternative, both candidates go to Tier 2's evidence-gathering and the more evidenced one wins — reflected in `Diagnosis.ruledOut` either way, so the alternative isn't silently dropped.

### Escape hatch: ambiguous incidents get a question, not a guess

Adapted from Claude Code's own `AskUserQuestion` tool guidance (`PROMPT-PATTERNS.md` §16): *"reserve for decisions where the answer changes what you do next — not for choices with a conventional default or facts you can verify yourself."* Most incidents have enough evidence (stack trace, recently-edited files, memory) to reach a real diagnosis without asking anything — that's the common case and should stay the common case. But when two root causes are genuinely equally evidenced and only the user knows which is intended behavior (e.g., "is this endpoint supposed to require auth, or is the 401 itself the bug?"), forcing a confident-sounding single answer is worse than asking. `Diagnosis.clarifyingQuestion?: string` (added to the schema below) is populated only in this genuinely-blocked case — never as a substitute for investigation the tools could have done instead.

---

## 4. Tool surface

Read-only in this phase. Every tool: Zod schema, `strict: true`, prescriptive description stating *when* to call it (Sonnet 5 follows trigger conditions in descriptions literally, and that literalism is worth exploiting).

| Tool | Purpose | Notes |
|---|---|---|
| `read_file` | Read a file or line range | Cap at 2000 lines; force ranges on large files |
| `grep` | Regex search across the project | Respect `.gitignore`; cap results |
| `list_files` | Glob | |
| `git_log` | Recent commits touching a path | Bug is usually in recently-changed code |
| `git_blame` | Who/when for a line range | |
| `memory_search` | Hybrid retrieval from Phase 2 | Top-3, 200-char previews |
| `memory_get` | Full chunk by ID | |
| `memory` | The `memory_20250818` tool | Write path; Phase 2 handlers |
| `run_readonly_command` | Allowlisted: `npm ls`, `pip show`, `node --version`, `git status` | **Allowlist, not blocklist.** Reject shell operators. |
| `view_screenshot` | Attach a captured screenshot to the turn | Downsample to 1080p |

`run_readonly_command` is the one with teeth. Allowlist executables explicitly; reject `&&`, `|`, `;`, backticks, `$()`. A blocklist is not sufficient — this is model output, and the model is not adversarial but the codebase it reads might be.

### The hardline floor

Beneath the allowlist, add one more layer that has nothing to do with what this phase's tools can request: a small, hand-maintained list of command patterns (`rm -rf`, `git push --force`, `git reset --hard`, `DROP TABLE`, writes under `~/.ssh` or `~/.aws`) that are refused **unconditionally, in code, with no configuration path that re-enables them** — not by this phase's allowlist, not by a future confidence-tier auto-apply mode, not by a user setting. Phase 3 never needs this floor itself (its tools are read-only), but implement it here as a shared module (`packages/core/src/security/hardline.ts`) because Phase 4's patch-apply and command-execution paths import the exact same list rather than maintaining a second one. Two allowlists that drift out of sync is worse than one that's slightly conservative.

---

## 5. Prompt cache architecture

At $3/MTok input, cache discipline is the difference between viable and not. Caching is a **prefix match** — one changed byte anywhere invalidates everything after it. Render order is `tools` → `system` → `messages`.

**Layout:**

```
[ tools           ]  deterministic order, sorted by name — NEVER varies
[ system          ]  frozen prose. No dates, no UUIDs, no session IDs.
[ ─────────────── ]  ← cache_control breakpoint
[ memory bootstrap]  USER.md + MEMORY.md + today/yesterday
[ ─────────────── ]  ← cache_control breakpoint (per-session stable)
[ incident        ]  volatile — never cached
[ turns           ]  volatile
```

**Rules, each of which has bitten someone:**
- No `new Date()`, `Date.now()`, session ID, or user ID in the system prompt. Inject them as a user-turn block *after* the last breakpoint.
- Sort tools by name. A `Map` iteration order change silently kills the cache.
- `JSON.stringify` with sorted keys anywhere serialized content enters the prefix.
- **Sonnet 5's minimum cacheable prefix is 1024 tokens.** Shorter prefixes silently don't cache — no error, just `cache_creation_input_tokens: 0`.
- Max 4 breakpoints. We use 2, leaving headroom for Phase 4.
- **20-block lookback:** a breakpoint walks back at most 20 content blocks to find a prior entry. Agentic loops blow past this with tool_use/tool_result pairs. Insert an intermediate breakpoint roughly every 15 blocks in long turns, or the cache silently stops hitting mid-session.
- Sonnet 5 does **not** support mid-conversation system messages — operator context must go in a user turn.

**Verification:** assert `usage.cache_read_input_tokens > 0` on the second and subsequent requests of every session. Make it a test, not a hope. If it's zero across identical prefixes, a silent invalidator is present — diff the rendered bytes of two requests to find it.

---

## 6. Vision

Screenshots are the most expensive input available. Discipline:

- Sonnet 5 supports up to 2576px on the long edge, ~4784 tokens per image at the limit — roughly 3× prior models.
- **Downsample to 1080p by default.** Attach full resolution only when the incident kind is `layout`/`visual` and the model explicitly asks.
- Never attach more than 2 images per session without user opt-in.
- Coordinates map 1:1 to pixels — no scale-factor math. Any coordinate-rescaling logic inherited from older-model examples is now a bug.
- Attach a screenshot only when it can change the answer. A `TypeError` in a stack trace does not need a picture.

---

## 7. Structured output

The `Diagnosis` is produced via structured outputs — not parsed out of prose.

```ts
const DiagnosisSchema = z.object({
  rootCause: z.object({
    file: z.string(),
    line: z.number(),
    explanation: z.string(),          // 2-4 sentences, no preamble
  }),
  confidence: z.number().min(0).max(1),
  evidence: z.array(z.object({
    kind: z.enum(["file","memory","git","command","screenshot"]),
    ref: z.string(),                   // path:line, chunk id, sha
    supports: z.string(),
    verdict: z.enum(["confirmed","plausible"]).optional(),  // set by the Phase 7 §3 independent re-verification pass, not the primary diagnosis turn
  })).min(1),
  priorOccurrences: z.array(z.string()),   // session slugs
  proposedApproach: z.string(),            // NOT a patch — Phase 4 owns patches
  ruledOut: z.array(z.string()),
  clarifyingQuestion: z.string().optional(),  // set only when genuinely blocked — see "Escape hatch" above
});
```

Use `client.messages.parse()` with `zodOutputFormat`. Notes: `additionalProperties: false` is required on objects; numeric/string constraints (`min`/`max`/`minLength`) are not enforced server-side — the SDK strips them and validates client-side, so validate `confidence` yourself. Structured outputs are incompatible with citations (400) and with prefills.

**`evidence` must be non-empty.** An unsourced diagnosis is a guess, and the whole pitch is that this thing shows its work. Reject and retry once if evidence is empty.

**`ruledOut`** is cheap and disproportionately valuable — it's what makes a human trust the output, and it feeds memory as negative knowledge ("we already checked the interceptor; it's not that").

**Three-state verdict, not binary.** Each evidence item's `verdict` comes from a *separate, independent* verification call (Phase 7 §3) — fresh context, no shared history with the primary diagnosis, given only the claim and the file it cites, asked to find reasons it's wrong rather than confirm it. Three outcomes, adapted from Claude Code's own code-review verification pattern (`PROMPT-PATTERNS.md` §3): **CONFIRMED** — can name the exact input/state that triggers it and quote the line; **PLAUSIBLE** — the mechanism is real but the trigger condition is uncertain (timing, env, config); **REFUTED** — factually wrong, or guarded elsewhere in code the primary diagnosis didn't see. `REFUTED` items are stripped before the diagnosis is shown to a human — they were never real evidence — and the strip rate is the hallucination-rate metric Phase 7 tracks. This is why `Diagnosis.evidence` schema only has two possible `verdict` values (`confirmed`/`plausible`) rather than three: a `refuted` item doesn't survive to be displayed, so the field never needs to represent it.

---

## 8. Prompt design notes (Sonnet-5-specific)

- **It follows instructions literally.** State scope explicitly when something should apply broadly. Holdover "be concise" directives from older models now over-apply — re-baseline them.
- **It's more agentic by default** and reaches for tools and self-verification readily. You will more often need to *cap* tool use than encourage it.
- **It narrates progress well by default.** Delete any "summarize after every N tool calls" scaffolding — it's counterproductive now.
- **Verbosity calibrates to task complexity.** Tune with positive examples of the desired output, not with "don't do X."
- Keep the system prompt frozen. Every tuning iteration that edits it invalidates the cache — batch prompt changes into deliberate releases.

---

## 9. Cost instrumentation

Not optional, and not a Phase 5 concern. Every request records: model, `input_tokens`, `output_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`, image count, tool-call count, wall time, and computed USD.

Total prompt size is `input_tokens + cache_creation + cache_read` — reading `input_tokens` alone will make you think the agent is far cheaper than it is.

Surface a per-incident cost in the UI. A developer tool that spends money invisibly loses trust the first time someone reads a bill.

---

## 10. Task breakdown

1. Anthropic client wrapper: key from `SecretStorage`, retries, typed error chain (`NotFoundError` → `RateLimitError` → `APIStatusError` → `APIConnectionError`), cost recording middleware.
2. Prompt assembly module with enforced cache layout + a `assertCacheable()` guard.
3. Tool implementations, all Zod + `strict: true`.
4. Tier 0 fingerprint resolver.
5. Tier 1 Haiku triage (structured output: `{ kind, severity, needsDeepAnalysis, searchQueries[], procedureHint? }`).
5a. `packages/core/src/security/hardline.ts` — the shared unconditional blocklist, imported here (unused by any tool yet) and by Phase 4's apply/execute paths. Write the "cannot be overridden by any config" test now, before Phase 4 needs it.
6. Tier 2 agentic loop, with `pause_turn` handling and iteration cap.
7. Structured `Diagnosis` output + evidence validation + one retry on empty evidence.
8. Vision attachment policy (downsample, count limits, kind-gating).
9. Context editing wiring (`clear_tool_uses_20250919`) for long sessions.
10. Diagnosis UI: webview panel showing root cause, confidence, clickable evidence links, prior occurrences, cost, and — when `clarifyingQuestion` is set — a blocking prompt in place of the confidence/evidence display, since a question means there isn't yet a real diagnosis to show.
11. **Benchmark harness** in `packages/evals` — runs all 16 seeded bugs, scores against `bug.json`, emits accuracy + cost + cache-hit report as JSON and Markdown.

---

## 11. Exit gate

Against the 16 seeded fixture bugs (8 JS/TS, 8 Python), cold memory:

1. **Root-cause file correct: ≥ 75% (12/16).**
2. **Root-cause line within ±5: ≥ 60% (10/16).**
3. **Mean cost per incident < $0.15**; p95 < $0.30.
4. **Cache hit rate ≥ 70%** measured as `cache_read / (cache_read + cache_creation + input)` across multi-turn sessions.
5. **Tier-0 hit rate = 100%** on a second run of the identical suite (memory now warm) — and cost for that second run **< $0.01 total**. This is the headline number; make it a chart.
6. Every `Diagnosis` has ≥1 evidence item with a resolvable ref. Zero exceptions.
7. Confidence is calibrated: bucket diagnoses by confidence; ≥0.8 bucket is ≥80% correct, ≤0.4 bucket is ≤40% correct. If confidence is uncorrelated with correctness it's worse than useless — it's actively misleading.
8. No request ever sends `temperature`/`top_p`/`top_k`/`budget_tokens` or a prefill — asserted in a request-shape unit test.
9. `pause_turn` handling verified with a forced-pause integration test.
10. Zero secrets in any outbound request body — asserted by scanning captured request payloads in the benchmark run.
11. **Hardline floor test.** Every pattern in `hardline.ts` is refused when attempted via every code path that can reach it, including with every permissive setting simultaneously enabled. No setting, flag, or future confidence tier flips this.
12. **Multi-angle coverage:** at `high` effort, at least 2 of the 16 fixture bugs are ones where the symptom-local angle alone produces the wrong file (verified by disabling the other angles and re-running), and the full multi-angle pass corrects them — proof the extra angles earn their cost rather than being redundant with the default.
13. **Clarifying-question restraint:** across the full 16-bug corpus (all unambiguous by construction), `clarifyingQuestion` is set **zero** times — a fixture suite with a known answer for every bug should never trigger the escape hatch; if it does, the bar for "genuinely blocked" is miscalibrated too low.

**Caveat for Phase 6:** incidents sourced from Slack, meeting transcripts, or PR comments rarely carry a stack trace and should not be scored against gates 1–2 above. Track them as a separate cohort with its own — lower — accuracy bar rather than letting a weak conversational-incident number quietly blend into this headline metric.

---

## 12. Risks

| Risk | Mitigation |
|---|---|
| Cost overrun in the loop | Task budgets (Phase 4), iteration caps, tier gating, per-run ceiling that hard-stops |
| Cache silently not hitting | `assertCacheable()` + gate metric #4 + byte-diff debugging tool |
| Confidence miscalibrated | Gate #7 makes it a blocker, not a nice-to-have |
| Model over-reaches into fixing | System prompt scopes it to diagnosis; no write tools exist yet — enforced by capability, not instruction |
| Benchmark overfitting to 16 fixtures | Add 10 real bugs from your own git history before Phase 4's gate |
| Sonnet 5 too weak on hardest bugs | Effort ladder to `high`/`xhigh`; document which bug classes need it |

---

## 13. Definition of done

Break a fixture, click Diagnose, and in ~20 seconds get the right file and line, three clickable pieces of evidence, a note that this happened before on July 12th, and a cost readout under fifteen cents. Run it again and it answers instantly for free.
