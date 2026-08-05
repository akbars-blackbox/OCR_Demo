# Phase 9 — Conversational Surface

**Goal:** a chat entry point into the engines that already exist — nothing more. Every capability below is a dispatch to something Phases 1–8 already built; this phase adds zero new decision-making power to the system, only a more natural way to invoke the decision-making power it already has.

**Prerequisite:** Phases 1–8 gates green. This phase has no engine of its own to be green independently of — it's a UI/routing layer over engines that must already work.

**Where this came from:** a friend's "Collaboration Layer" master prompt, scoped down hard — see the assessment above this file for exactly what changed and why. The one-sentence version: their spec describes a new subsystem; this phase describes a new *interface*.

---

## 1. The one rule everything below follows

**Chat text is a request, never a bypass.** Every action a chat message can trigger is the same structured action an existing UI button already triggers, through the same approval gate that action already has. A user typing "rollback" in chat produces the *proposal* to restore a checkpoint — Phase 8 §3's diff preview and confirmation still fire exactly as if the Timeline UI's Restore button had been clicked. A user typing "retry with a focus on the auth flow" produces the same "Retry with guidance" action Phase 4 §6's panel already exposes. Nothing new is authorized by chat that wasn't already authorized by the panel it's standing in front of.

This is the corrected version of the friend's "Guardrails" section — instead of restating "never bypass approval, never bypass sandbox" as instructions to hope the model follows, it's structural: the chat surface's dispatcher has no direct handle to `hardline.ts`-guarded functions, `git apply`, or the Timeline's restore mechanism. It only has handles to the same *proposal-generating* functions the existing panels call, which is a capability restriction, not a prompt restriction — the same "guardrail is architecture, not instruction" pattern `GUARDRAILS.md` §1 already establishes everywhere else.

---

## 2. What the chat actually does — four buckets, not six modes

No mode classifier. A single small router (Haiku-tier, same cost class as Phase 3's Tier 1) decides which existing path a message reaches — the *routing* is the only new logic; everything past it is a call into an existing system.

| Bucket | Example input | Routes to (existing, unchanged) |
|---|---|---|
| **Read-only query** | "Have we seen this before?" / "Why is confidence low here?" / "Show me the timeline for this fix" | `memory_search` (Phase 2), the active `Diagnosis.evidence` (Phase 3), Phase 8's Timeline listing, session history — whatever the question is actually about. Answers are grounded in what these return; never invented. |
| **Steering message** | "Ignore Redis, look at the OAuth flow" / "Don't touch tests" | Appended as a user turn to the **currently-running** Tier 2 diagnosis session (Phase 3 §3's agent loop already accepts mid-session turns — this is not a new capability, just a new place to send one from). Ephemeral: scoped to this session, never auto-persisted — see §4. |
| **Control request** | "Retry that" / "Roll back to before this fix" / "Cancel it" | Generates the *same proposal* the corresponding existing UI action generates (Phase 4's retry-with-guidance, Phase 8's restore, a cancel on the running Tier 2 call) — and stops there. The existing confirmation UI for that action still owns the actual execution. |
| **Preference statement** | "Always use the repository pattern here" / "Prefer SQLAlchemy over raw SQL" | `USER.md`, immediately, as a dated directive (Phase 2 §2's existing format) — no evidence required, because a stated preference doesn't need to be verified to be worth recording, the same way Phase 2 already treats `feedback`-type memories (`PROMPT-PATTERNS.md` §1). **Never** routed to `PROCEDURES.md` directly — that file's gate (Phase 4 §7: succeeded on ≥2 distinct fingerprints) can't be satisfied by an assertion, only by outcomes. |

A message that doesn't cleanly fit — "should we migrate to gRPC," general architecture review, anything outside a specific incident/fix/memory question — gets a direct, honest answer: **this is out of scope for what Omni does.** Don't silently attempt it with whatever context happens to be loaded; say so. See §6.

---

## 3. Grounding — the router doesn't get to invent

For the read-only bucket specifically: every claim in a chat answer must trace to something a real read call actually returned — `memory_search` hits, the active `Diagnosis`'s own evidence, Timeline entries, session transcripts. This is the same discipline Phase 3 §7 already requires of `Diagnosis.evidence`, just applied to conversational answers instead of the structured schema. If nothing relevant comes back from those reads, the honest answer is "I don't have anything on that" — not a plausible-sounding guess dressed as an answer, which is exactly the failure mode the friend's prompt was right to worry about ("never fabricate evidence") but that risk lives in the *implementation discipline*, not in a guardrail bullet point that can be silently forgotten under load.

---

## 4. Live steering context — ephemeral by construction, not by promise

The friend's "Live Human Guidance" concept is good and already nearly free to build: a steering message (bucket 2) is just another turn in Phase 3's existing agent-loop conversation. What makes it *ephemeral* rather than accidentally permanent is that nothing writes it to `.omni/` — it lives only in that session's message history, exactly like any other turn, and evaporates when the session ends unless Phase 2 §7's normal consolidation gates decide it's worth promoting (which requires the usual evidence, not just having been said). No new "temporary context" mechanism needs building — this is Phase 3's conversation doing what it already does, just receiving turns from a chat box instead of only from the Diagnosis panel's own controls.

---

## 5. Status — a line, not a permanent dashboard

The friend's right panel (Current Incident / Diagnosis / Sandbox / Verification / Branch / Tool Execution / Repair Status, always visible) over-serves the common case — most chat interactions are a single question, not an active multi-stage repair. Borrowing the restraint in Claude Code's own `TodoWrite` guidance (`PROMPT-PATTERNS.md` §22: *"skip using this tool when the task is purely conversational"*): show a compact status line only when an engine is actually mid-flight (a Tier 2 diagnosis running, a Phase 4 repair loop attempting), and let it disappear otherwise. When a user returns to VS Code after being away with something in flight, use an away-summary style recap — under 40 words, lead with the goal and current step and the one next action, skip the root-cause narrative — adapted directly from Claude Code's own away-summary prompt (`PROMPT-PATTERNS.md` §21); the full detail is one click away in the Diagnosis/Review panel that already owns it.

---

## 6. Explicitly out of scope

- **General architecture advisory** ("should we migrate to gRPC," "review my architecture," scalability evaluation) — a different product (an engineering advisor) than the one this plan builds (a debugging tool with durable memory). Not routed anywhere; the chat says so plainly rather than attempting a confident-sounding answer from whatever context happens to be loaded.
- **A parallel command-execution surface.** Per §1, nothing here gets a new way to mutate the real repository, bypass verification, or skip approval — if a requested action has no existing proposal-generating function to call, the chat cannot invent one on the spot.
- **Coordinator/worker multi-agent fan-out.** Claude Code's own coordinator-worker pattern (`PROMPT-PATTERNS.md`) is built for parallel subagents dividing independent work — Omni runs one diagnosis per incident, not a team of workers to coordinate. Not needed here; noted so nobody reaches for it by reflex because the source material has it.

---

## 7. Task breakdown

1. Intent router (Haiku-tier): four-bucket classification per §2, reusing Phase 3's triage-cost profile and cache discipline.
2. Read-only query handler: fan out to `memory_search`, active `Diagnosis`, Timeline, session history based on what the question is about; assemble a grounded answer, never an invented one (§3).
3. Steering-message handler: append to the active Tier 2 session's turn history (Phase 3 §3) — no new conversation engine.
4. Control-request handler: map to the existing proposal-generating call for each action (retry-with-guidance, restore-checkpoint, cancel) — verify at implementation time that none of these calls execute directly; every one returns a proposal the existing confirmation UI still owns.
5. Preference-statement handler: write to `USER.md` per Phase 2 §2's format, immediately, no evidence gate.
6. Compact status line + away-summary recap (§5), shown conditionally, not as a permanent panel.
7. Out-of-scope response for anything the router can't confidently place in the four buckets (§6) — an honest "not what this does" over a confident guess.

---

## 8. Exit gate

1. **No new mutation path:** a code-level audit confirms the chat dispatcher's only handles into Phase 4/Phase 8 are the same proposal-generating functions the existing UI buttons call — none of them execute without the existing confirmation UI firing. This is the load-bearing test in this phase; everything else is UX polish by comparison.
2. **Grounding test:** for every read-only query in a 20-question eval set, every claim in the response traces to an actual `memory_search`/`Diagnosis`/Timeline/session result — zero fabricated citations, measured the same way Phase 7 §3 measures diagnosis hallucination rate.
3. **Ephemerality test:** a steering message from a chat session never appears in `.omni/` unless it independently cleared Phase 2 §7's normal consolidation gates — confirmed by inspecting `MEMORY.md`/`PROCEDURES.md` after a session with steering input and no qualifying outcome.
4. **Routing split test:** "always use the repository pattern" lands in `USER.md`; a genuinely evidence-backed repeated strategy still only reaches `PROCEDURES.md` through Phase 4 §7's existing gate, never directly from a chat statement — confirmed by a test that asserts a bare preference statement alone never creates a `PROCEDURES.md` entry.
5. **Out-of-scope test:** "should we migrate to gRPC" and similar architecture-advisory prompts get the explicit out-of-scope response, not an attempted answer.
6. **Status restraint test:** the status line is absent for a plain read-only question and present only while an engine call is actually running.

---

## 9. Risks

| Risk | Mitigation |
|---|---|
| Control-request handler accidentally gets a direct execution path during implementation, not just a proposal path | Gate #1 is a structural code audit, not a behavioral test alone — the review checks the dispatcher's actual function signatures, not just observed outcomes |
| Chat becomes a second UI competing with the Diagnosis/Review/Timeline panels instead of a front door to them | §5's restraint principle — no new panel framework, no new right-side dashboard; the chat opens/focuses the existing panels rather than re-rendering their content |
| Preference statements silently leak into `PROCEDURES.md` | Gate #4 makes the split a tested invariant, not a documentation note |
| Router misclassifies a control request as a read-only query (or vice versa) and either fails to act or acts unexpectedly | Ambiguous classifications default to read-only + a clarifying question, never to the more consequential bucket — same "when blocked, ask" posture as Phase 3's `clarifyingQuestion` escape hatch |

---

## 10. Definition of done

Ask "why is confidence low on this one?" and get an answer citing the actual evidence, not a plausible-sounding paragraph. Type "don't touch the tests" mid-investigation and watch the next diagnosis turn actually respect it. Type "roll back that last fix" and land exactly on Phase 8's existing restore confirmation — never past it. Say "always use the repository pattern here" and find it in `USER.md` a moment later, never quietly promoted to a procedure it hasn't earned.
