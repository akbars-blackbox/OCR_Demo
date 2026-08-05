# Phase 7 — Evaluation & Continuous Improvement

**Goal:** Make every subsystem's quality a measured number, not a belief — continuously, not as a one-time bar cleared on the way out of a phase.

**Prerequisite:** Phases 1–6 gates green. Phase 7 measures what they built; it can be scaffolded in parallel with Phase 5/6 (corpus format, harness skeleton), but its metrics are only meaningful once the corresponding phase exists.

---

## 1. What this phase actually adds — credibility check first

A friend's suggestion prompted this phase, structured closely around their proposal because the structure is genuinely good. But it's worth being precise about what's new here versus what already exists, since claiming this invents evaluation from scratch would be dishonest — **every phase in this plan already has exit-gate tests measuring exactly these things**: Phase 1's capture accuracy, Phase 2's recall@3 golden set, Phase 3's root-cause accuracy and confidence calibration, Phase 4's verified-fix rate and regression rate, Phase 5's nightly CI and model-upgrade harness, Phase 6's connector-parity and prompt-injection probes.

**What's actually missing, and what this phase adds:**

1. **Continuity.** Exit gates are a bar cleared once, to leave a phase. Nothing currently re-runs them forever as regression tests against every future change. Phase 7 turns every existing gate into a permanent, continuously-scored suite.
2. **A true end-to-end metric.** No existing gate measures the *full pipeline* success rate (Incident → Memory → Diagnosis → Repair → Verification → Approved). This is the one number the per-phase gates structurally cannot produce — five independently-90%-passing stages compound to ~59% end-to-end, and only measuring the whole chain catches that.
3. **Two genuinely new evaluation targets** that don't belong to any single existing phase: procedural-memory success tracking (does a stored fix strategy actually keep working?) and memory-quality scoring (is a given memory entry still trustworthy?).
4. **Regression-blocking with real thresholds**, not just "fail the build" — Phase 5 §6 already gestures at this; this phase makes it precise.

Phase 5 §6 stood up the infrastructure (`packages/evals`, nightly CI, model-upgrade harness, prompt-change harness) — that doesn't move. This phase is the content it runs.

---

## 2. Per-subsystem metrics

Each row cites the phase/gate that already measures a version of this once; the "continuous" column is what Phase 7 adds.

| Subsystem | One-time gate (existing) | Continuous suite (this phase) |
|---|---|---|
| Incident Capture (Phase 1) | `primaryLocation` accuracy ≥75%, fingerprint stability 100%, no collisions, redaction leak-free | Same tests, re-run on every commit against a growing corpus of real captures, not just the 16 fixtures |
| Memory Retrieval (Phase 2) | recall@3 ≥0.85 on a 40-pair golden set | Same, plus tracked over time as the corpus grows — recall should hold or improve, never silently regress as `MEMORY.md` and sessions accumulate |
| Diagnosis (Phase 3) | root-cause file ≥75%, line ±5 ≥60%, confidence calibration, evidence non-empty | Same, plus **hallucination rate** — see §3 |
| Repair (Phase 4) | verified-fix rate ≥50%, zero regressions, cost ceiling | Same, plus retry-count and repair-time distributions tracked as trend lines, not pass/fail |
| Security / Guardrails (`GUARDRAILS.md`) | hardline-floor test, egress test, staleness/scope-guard tests, prompt-injection probe — each defined once in its owning phase | All run together as one **adversarial regression suite**, on every change, not just at each phase's exit |
| Connectors (Phase 6) | routing false-positive/negative, pairing proof, dedupe proof | Same, tracked as its own cohort — never blended into Phase 3's stack-trace-bug accuracy number, per Phase 3's existing caveat |
| Procedural memory (Phase 2 §2a / Phase 4 §7) | *(none previously)* | Per-procedure success rate over repeated use — §4 |
| Memory quality (Phase 2 / `GUARDRAILS.md`) | *(none previously)* | Per-entry evidence/trust score — §5 |
| Timeline / Rollback (Phase 8) | Round-trip, atomicity, and non-destructive-restore tests — `PHASE-8-TIMELINE.md` §8 | Same tests, continuous, plus restore latency and checkpoint storage growth tracked as trend lines |
| **End-to-end pipeline** | *(none previously — the gap this phase exists to close)* | Full-path success rate, cost, and latency — §6 |

---

## 3. Diagnosis evaluation — hallucination rate

Phase 3's `Diagnosis.evidence[]` requires non-empty evidence, but nothing currently checks whether each evidence item is *actually true* — a `ref` can point at a real file/line while the claim in `supports` is wrong. Phase 3 §7 already adopts a three-state verdict per evidence item (`CONFIRMED` / `PLAUSIBLE` / `REFUTED` — see `PROMPT-PATTERNS.md` §3 for where that came from) precisely so this is measurable: **hallucination rate = the fraction of evidence items that a second, independent verification pass marks `REFUTED`.** Run the verification pass with a separate Sonnet 5 call (fresh context, the diagnosis + the evidence item + the file it cites, nothing else) so it can't just agree with itself. Track this per-diagnosis and in aggregate; a rising hallucination rate is the earliest warning sign that a prompt change or model swap degraded diagnosis quality, often before root-cause accuracy itself visibly drops.

---

## 4. Procedural memory evaluation

Every time Tier 1 surfaces a `PROCEDURES.md` hint (Phase 3 §2) and Tier 2 doesn't rule it out (i.e. it's not in `Diagnosis.ruledOut`), record the eventual outcome against that procedure: verified fix → success, verification failure or incident recurrence with the same fingerprint → failure. Aggregate per procedure entry:

```
Procedure: "React useEffect infinite loop — check dependency array identity first"
Uses: 14   Successes: 12   Failures: 2   Success rate: 86%
```

A procedure whose success rate drops below a threshold (default: <50% over ≥5 uses — small-sample noise below 5 uses isn't a signal) is flagged in `DREAMS.md`-style output for human review, **never auto-deleted** — consistent with the rest of this plan's "never silently delete, always human-reviewable" posture (Phase 2's memory-tool handlers already refuse `delete` on curated files; this is the same principle applied to a scoring outcome rather than a tool call). A human can retire it, edit it, or decide the low rate reflects a genuinely hard bug class rather than a bad strategy.

---

## 5. Memory quality scoring

The friend's strongest addition, and it closes a real gap: right now every retrieved memory chunk is trusted equally regardless of whether it's ever been right. Three-way ownership split, so this doesn't get defined three times in three files:

- **Phase 2 owns the data.** Every `memory_search` hit that gets cited in a `Diagnosis.evidence` item, and every terminal outcome that evidence contributed to, is journaled (extending the existing mutation journal from Phase 2 §4 to also journal *retrieval-and-outcome* events, not just writes).
- **`GUARDRAILS.md` owns the policy** — why this exists (the Memory Poisoning guardrail) and the retirement rule (flag, never silent-delete).
- **This phase owns the score and the dashboard.** Composite 0–100 per memory entry:

```
score = w1 * successRate + w2 * log(timesRetrieved + 1) + w3 * recency - w4 * contradictionCount
```

Exact weights are a tuning exercise once real data exists — don't hand-pick them now and treat them as final. What matters structurally: a memory cited once and never contradicted starts modestly (weak evidence, per the friend's framing); a memory cited 40 times across distinct incidents with a 95% downstream success rate should rank far above it. Surface the score in the Memory Health panel (Phase 5 §5) and rank `memory_search` results by a blend of relevance and this score — not relevance alone — so a stale or once-wrong fact doesn't outrank a well-evidenced one just because it's a closer semantic match.

---

## 6. End-to-end pipeline evaluation

The metric none of the per-phase gates can produce on their own:

```
Incident → Memory Retrieval → Diagnosis → Repair → Verification → Human Approval → Applied
```

Run the full corpus through the full pipeline (not phase-by-phase in isolation) and report:

- **Full-path success rate** — Incident captured correctly AND relevant memory retrieved AND root cause correctly diagnosed AND a fix generated AND verified AND (in the benchmark harness, auto-)approved. This is deliberately strict — a diagnosis that's right but a repair that fails counts as a pipeline failure, because from the user's perspective it is one.
- **End-to-end cost and latency**, distinct from any single phase's number — this is what actually lands on a bill or a clock for a real incident.
- **Attribution** — when the full path fails, which stage broke it. This is what turns "the pipeline is at 61%" into an actionable next step rather than a single scary number.

This is the headline metric for the Memory Health / Cost dashboards in Phase 5 §5, and the one worth putting on a slide: not "diagnosis accuracy is 87%," but "a bug goes from capture to an approved, verified fix N% of the time, in M seconds, for $X."

---

## 7. Methodology note — SWE-bench, and why we don't adopt the dataset

Phase 4's benchmark harness (seeded bugs + golden root cause + hidden-test verification) is structurally the same methodology SWE-bench uses to evaluate automated repair — bug description, environment, expected patch, validated by held-out tests. Worth naming the parallel; **worth deliberately not adopting the actual SWE-bench dataset.** It's GitHub-issue-scale Python repositories selected to benchmark raw model coding capability across arbitrary codebases — a different target than diagnosing and fixing bugs in *this specific* JS/TS + Python web/API project using *this project's own memory*. Running our pipeline against SWE-bench would produce a number that's expensive to obtain and answers a question we're not asking. Keep the corpus self-curated: Phase 1's 16 fixtures, Phase 5 §6's ≥20 real bugs mined from git history, and — the loop that actually matters long-term — every bug the agent gets wrong in real use, captured as a new fixture with one command (`Omni: Save as Eval Fixture` on any incident) so the corpus grows from genuine failures instead of staying frozen at launch size.

---

## 8. Regression gating

Formalizes Phase 5 §6's "fail the build on regression beyond a threshold" into concrete per-metric thresholds, checked on every change to prompts, tools, or the model ID:

| Metric | Regression threshold | Action |
|---|---|---|
| Root-cause accuracy | drops >5 points vs. 7-day rolling average | Block merge |
| Hallucination rate | rises >5 points | Block merge |
| Verified-fix rate | drops >5 points | Block merge |
| End-to-end success rate | drops >5 points | Block merge |
| Any security/adversarial probe (§2's suite) | any new failure | Block merge, no threshold — these are pass/fail, not graded |
| Mean cost per incident | rises >20% | Warn, don't block — cost regressions are a product decision, not automatically a quality regression |
| Cache hit rate | drops >10 points | Warn, don't block — investigate before it becomes a cost problem |

"Block merge" means the CI job Phase 5 §6 already runs fails the build — no new mechanism, just real numbers behind the existing "fail the build" language.

---

## 9. Task breakdown

1. Promote each phase's existing exit-gate tests into `packages/evals` as permanently-runnable suites (not new tests — wiring existing ones to run continuously).
2. Hallucination-rate verification pass: independent second-call verifier, wired into the diagnosis benchmark harness from Phase 3.
3. Procedural-memory outcome journal + per-procedure aggregation + `DREAMS.md`-style low-success flagging.
4. Memory-quality retrieval-and-outcome journal (extends Phase 2's mutation journal) + composite scoring + Memory Health panel wiring (Phase 5 §5).
5. End-to-end pipeline runner: executes the full corpus through the complete Incident→Approved path, records per-stage attribution on failure.
6. Regression-gate CI job with the §8 thresholds; dashboard (reuses Phase 5 §5's observability surface, doesn't duplicate it).
7. `Omni: Save as Eval Fixture` command — turns any real incident (especially a wrong one) into a corpus entry with one click.
8. Weight-tuning pass on the memory-quality formula (§5) once real retrieval-and-outcome data exists — explicitly not before.

---

## 10. Exit gate

1. Every Phase 1–6 exit-gate test is running continuously in CI, not just as a historical one-time pass — verified by re-running the full existing gate suite from this phase's harness and confirming identical results to the original per-phase runs.
2. Hallucination-rate measurement produces a non-trivial number on the existing 16-bug corpus (i.e., the independent verifier disagrees with the primary diagnosis at least once across the corpus — a 0% rate here is a sign the verifier isn't independent enough, not a sign of perfection).
3. Procedural-memory tracking: seed 2 procedures with known outcome histories (per Phase 4 §9's gate 15 fixtures), confirm success-rate computation matches hand-calculation, confirm a <50%-over-5-uses procedure is flagged, not deleted.
4. Memory-quality scoring: two memory entries with deliberately different retrieval/outcome histories produce different scores in the expected direction; the Memory Health panel displays them.
5. End-to-end pipeline runner produces a single full-path success rate on the 16-bug corpus with correct per-stage attribution on every failure.
6. Regression gate: deliberately regress one metric (e.g., lower `effort` to `low` across the board) and confirm CI blocks the merge with the correct metric named in the failure message.
7. `Omni: Save as Eval Fixture` turns a live incident into a corpus entry that the next benchmark run picks up automatically.

---

## 11. Risks

| Risk | Mitigation |
|---|---|
| Eval suite becomes stale/ignored, same fate as the friend warned about ("I think it works") | Regression gate actually blocks merges (§8) — not a dashboard nobody looks at |
| Hallucination-rate verifier just agrees with the primary diagnosis (not independent) | Fresh context, no shared conversation history, explicitly instructed to look for reasons the claim is wrong, not confirm it |
| Memory-quality formula weights are guessed and wrong | Explicitly deferred to a tuning pass on real data (§9 task 8) — ship the mechanism, not a confident-but-arbitrary formula |
| Corpus stays frozen at launch size, evals stop reflecting reality | `Omni: Save as Eval Fixture` makes growing it a one-click action on every real failure |
| Chasing SWE-bench-style prestige metrics that don't match our niche | §7 states explicitly why we don't adopt that dataset |

---

## 12. Definition of done

Every number in this plan's other exit gates — 75% root-cause accuracy, 50% verified-fix rate, recall@3 of 0.85 — is a live, continuously-updated figure on a dashboard, not a memory of a test that passed once in Phase 3. A prompt change that quietly makes diagnoses 8% more likely to cite evidence that isn't real gets caught in CI before it ships, not by a user three weeks later.
