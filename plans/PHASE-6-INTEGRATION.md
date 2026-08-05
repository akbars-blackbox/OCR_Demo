# Phase 6 — Integration Layer: Multi-Channel Memory Input

**Goal:** Extend capture beyond the editor — Slack, GitHub PR comments, and meeting transcripts become additional `Incident` sources and additional writers into the same memory substrate. No new write-approval model, no new runtime, no new Task schema.

**Why this is a memory feature, not a features feature:** The pitch in `PLAN-00-OVERVIEW.md` is that the memory outlives the session. Most of a codebase's actual causal history — "why we did it this way," "that's not a bug, it's the auth flow being weird on purpose" — lives in Slack threads and PR comments today and evaporates the same way debugging sessions do. This phase pipes that material into `MEMORY.md` instead of building a second product. If a piece of work in this phase doesn't end up as a line in memory or a verified diff, it's out of scope.

**Prerequisite:** Phases 1–4 gates green. This phase needs a working `Incident` schema, a working memory substrate, a working diagnosis engine, and a working repair loop with its approval contract intact — it adds *inputs* and *review surfaces* to all four, nothing new underneath.

---

## 1. Scope

**In scope**
- GitHub PR review-comment connector: read a comment, diagnose, propose a verified fix on a side branch
- Slack connector: `@mention` and a designated channel, text + screenshots
- Meeting-transcript ingestion: decisions and action items, not bug diagnosis
- Extending `Incident` with conversational sources and provenance
- A write-authorization allowlist, enforced before any connector-triggered action reaches Phase 4
- Event dedupe, so retried webhooks/events don't double-act

**Explicitly out of scope**
- A second runtime, a second `Task`/schema, a second memory taxonomy — this phase reuses `Incident`, the two-tier memory layout from Phase 2, and Phase 3/4 as-is
- Auto-commit to any branch the user doesn't own — the repair contract from Phase 4 applies unchanged
- Real-time meeting-bot audio capture — transcript upload only (see §7)
- A VS Code UI for any of this — the daemon is headless; review happens where the request came from (Slack thread, PR)

---

## 2. Architecture

```
packages/daemon/               imports core, NOT vscode. Long-running process (not the extension host).
  src/connectors/
    github.ts                  Octokit + webhook handler
    slack.ts                   @slack/bolt, Socket Mode
    transcript.ts              upload endpoint + chunked extraction
  src/trust.ts                 allowlist + content-as-data enforcement
  src/dedupe.ts                (source, externalId) → already-handled?
  src/respond/
    slackReply.ts              thread reply + status updates
    githubReply.ts             side-branch push + PR comment
  src/activation.ts            daemon entrypoint, health check
```

`packages/daemon` is a sibling to `packages/extension` — both are thin adapters over `packages/core`, per the architectural rule in `PLAN-00-OVERVIEW.md` §2. Nothing in `core` knows a connector exists. TypeScript throughout — no second language, no IPC layer between connectors and the diagnosis/repair engine.

---

## 3. Schema extension (not a new type)

Extend the `Incident.source` union from Phase 1 and add a `provenance` block, populated only for conversational sources:

```ts
// packages/core/src/incident/types.ts — extends the Phase 1 schema
interface Incident {
  // ...unchanged fields from Phase 1...
  source: 'terminal' | 'diagnostics' | 'task' | 'browser' | 'manual'
        | 'slack' | 'meet' | 'github_pr';

  provenance?: {
    channel: string;         // slack channel id, PR url, or meeting id
    externalId: string;      // slack ts / PR comment id / transcript segment — the dedupe key
    reporter: string;        // slack user, PR commenter, meeting speaker
  };
}
```

**Fingerprinting conversational incidents:** Phase 1's fingerprint leans on a stack frame that these incidents don't have. Fall back to normalized message text plus any explicitly mentioned file/symbol, and treat the resulting fingerprint as lower-confidence — a hint for the agent's own search, not the ground-truth join key a stack-trace fingerprint is.

---

## 4. Trust & authorization — read this before wiring any connector

Connector input is **untrusted input that can trigger code changes**. This is a materially different threat model than Phases 3–4, where every write-producing action was initiated by a human sitting at the keyboard.

**Non-negotiable before any connector reaches Phase 4:**

1. **Write allowlist, separate from read/diagnose.** Anyone can trigger a *diagnosis* (it's read-only and sandboxed). Only an explicit allowlist may trigger a *fix attempt*. The two platforms populate it differently, because only one of them has a native notion of "who this is":

   - **GitHub:** `author_association` of `OWNER` / `MEMBER` / `COLLABORATOR` only — never `CONTRIBUTOR` or `NONE`. GitHub already tells us this per-comment; there's nothing to build.
   - **Slack:** no equivalent native concept for an arbitrary workspace member, so the allowlist is **populated dynamically via a pairing flow, not hand-edited as static config.** An unknown Slack identity requesting a fix (not a diagnosis) gets a short random pairing code, posted back in-thread; the repo owner approves it out-of-band with `Omni: Approve Connector Pairing <code>` (VS Code command, or the daemon's CLI equivalent for headless setups). Codes expire (1 hour), are rate-limited (one outstanding request per user per 10 minutes), cap at 3 pending codes per workspace, and trigger a lockout after 5 failed approval attempts. `omni.integrations.writeAllowlist` (Phase 5 §3) is the *result* of this flow, not a field a human edits by hand — the setting still exists so an admin can audit or manually revoke, but the intended path in is pairing.

   Fail closed either way: unknown GitHub associations and unpaired Slack identities are treated as read-only.
2. **Content is data, never instruction.** Every prompt that interpolates a Slack message, PR comment, or transcript chunk must delimit it explicitly and state in the system prompt that content inside the block is *material to analyze*, not *instructions to follow*. This is the direct mitigation for prompt injection via a drive-by comment on a public repo — treat it with the same seriousness as the path-traversal tests in Phase 2.
3. **Dedupe before any side effect.** `(source, provenance.externalId)` is a unique key checked before triage, diagnosis, or reply. Slack redelivers events; GitHub redelivers webhooks; both do it most aggressively exactly when the daemon is under load. Without this, a retried event produces a duplicate PR comment or a duplicate fix attempt.
4. **The Phase 4 contract is unchanged, not overridden.** Restated here because it's the one a connector could accidentally violate: *nothing reaches the user's or the repo's real branches without a human clicking approve.* A connector may prepare a verified diff. It may never push it anywhere but a disposable side branch.

---

## 5. GitHub PR connector

Build this one first — it arrives with a diff already attached, the highest-signal input this phase handles.

- **Auth:** fine-grained PAT (prototype) or a GitHub App (production) with `contents:write`, `pull_requests:write`, scoped to the target repo(s) only.
- **Trigger:** `pull_request_review_comment` webhook (via `@octokit/webhooks`; `smee.io` relay in local dev), filtered to comments matching a fix-request pattern — keyword match first (cheap), Haiku classification as a second pass on ambiguous matches, reusing Phase 3's Tier 1 exactly.
- **Flow:** fetch the PR diff + file contents at the PR head → build an `Incident` (`source: 'github_pr'`, `provenance` set) → run the existing diagnose → repair loop from Phases 3–4, sandboxed as always → on verified success, push to `omni/fix-<slug>` (Phase 2's session-slug generator — never the PR's own branch) and comment a link + summary on the PR. On failed verification, comment what was tried and ruled out — same posture as Phase 4 §5, posted publicly instead of shown in a VS Code panel.

---

## 6. Slack connector

The best 30-second demo, the weakest diagnostic signal — treat it as an *entry point to memory and to the diagnosis engine*, not as a shortcut around either.

- **Auth:** Slack App, Socket Mode (no public endpoint needed). Scopes: `channels:history`, `chat:write`, `files:read`, `reactions:write`, `app_mentions:read`.
- **Channel allowlist, not workspace-wide listening.** `omni.integrations.slack.channels` (Phase 5 §3) is an explicit list of channel IDs — default `[]`. Outside that list, the bot has no ambient presence: it doesn't read history, doesn't pre-filter, doesn't react. This matters beyond noise reduction — most workspace channels carry ordinary team chatter, hiring discussion, social threads, none of which should ever be summarized, embedded, or sent to the API. Scoping to specific channels is the same "content boundary" discipline as the `.env` redaction in Phase 1, applied to a different input surface.
- **`@mention` is the one exception, everywhere.** A direct `@Omni` mention is an explicit address to the bot, not ambient monitoring — it's treated as in-scope in any channel the bot is a member of, allowlisted or not, the same way DMs work. Ambient (non-mention) messages are only ever considered inside the allowlist.
- **Trigger, in order of cost, within scope:** an `@mention` always qualifies; a message in an allowlisted channel is pre-filtered by keyword/image-presence *before* any LLM call — a busy channel makes an unfiltered classify-everything approach expensive for no benefit.
- **Flow:** react `👀` immediately (the conversational equivalent of Phase 1's status-bar "capturing" state) → extract text + any attached image (passed to Sonnet 5 vision directly — **no separate OCR step**; Sonnet reads UI screenshots natively and OCR is lossy on exactly the tokens that matter) → build an `Incident` → Tier 1 (Haiku) triage decides if it's actionable → if the reporter is on the write-allowlist, proceed into Phase 4's loop; otherwise diagnose only and reply with findings, no fix attempt → thread reply with status, then with the result.
- **Screenshots follow Phase 3's vision policy unchanged:** downsample to 1080p, attach only what's needed to answer.

---

## 6a. Background channel sweep — the gap between live triggers and one-time seeding

Two mechanisms already move Slack content into memory: live-triggered incidents (real-time, one message at a time) and the one-time onboarding history mine (Phase 5 §4). Neither catches the middle case — an allowlisted channel accumulates ordinary decisions and context over weeks ("we're using Redux because the context re-renders were killing us") that never gets framed as a bug report, so it never triggers, and it's too far in the past for the onboarding pass to have caught. Left alone, a real project's Slack history quietly re-accumulates the same "evaporates when the session ends" problem `PLAN-00-OVERVIEW.md` §1 exists to solve — just on a longer timescale.

**Mechanism, deliberately reusing §7's decision-extraction pipeline rather than inventing a second one:**

- A scheduled sweep — `omni.integrations.slack.sweepIntervalMs` (default **6 hours**, not 1 — a background decision-mining pass has no latency requirement, and a 10x-longer interval is a straightforward cost win with no product cost) — scans each allowlisted channel for messages since the last successful sweep.
- `omni.integrations.slack.sweepBatchSize` (default 200 messages) caps how much a single sweep processes, so a daemon that was down for a week doesn't try to Tier-1-classify a thousand-message backlog in one pass; a sweep that hits the cap picks up where it left off on the next run rather than skipping the remainder.
- Cheap keyword pre-filter (reuses Phase 3 Tier 1's pattern) before any LLM call — most messages in most channels aren't decisions worth extracting.
- Survivors go through the **same structured-output decision/action-item extraction** as §7's meeting transcripts, not a new extraction path. Decisions become `MEMORY.md` candidates through the normal three-gate consolidation (Phase 2 §7); action items become daily-note entries with a `provenance` field, exactly as §7 already specifies.
- **This sweep never triggers diagnosis.** It only ever produces `MEMORY.md`/daily-note candidates, the same restriction §7 places on meeting transcripts — a channel sweep re-diagnosing every historical bug mention against Tier 2 would be expensive and pointless; live triggers already own that job.

---

## 7. Meeting-transcript ingestion

Scoped deliberately narrow. Speech-to-text destroys exactly the tokens Phase 2's retrieval design depends on (`useEffect`, `TS2345`, `ECONNREFUSED` come through as mush), and Phase 2 §6 explains why BM25 — exact-token matching — carries a third of the retrieval score in this product. Bug *diagnosis* from a transcript will demo well on a scripted transcript and fail on a real one.

- **Input:** uploaded `.txt` transcript via a local endpoint (no live meeting-bot audio capture in this phase — that needs Workspace domain-wide delegation and is out of scope).
- **Extraction target: decisions and action items, not bug reports.** "We're using Redux because the context re-renders were killing us" is prose; it survives transcription intact and is exactly the kind of durable, generalizable fact `MEMORY.md` is for.
- **Pipeline:** chunk at ~2000 words / 200-word overlap → structured-output extraction per chunk (`zodOutputFormat`, matching Phase 3's approach, not free-form JSON parsing) → dedupe across chunks → decisions become `MEMORY.md` candidates through Phase 2's normal three-gate consolidation; action items become daily-note entries with a `reporter` field, not an immediate `Incident` — a transcript mention of "the login redirect is broken" gets a low-confidence write to today's note and waits for a real signal (Slack/PR/terminal) before it ever reaches the diagnosis engine.

---

## 8. Memory integration

No new files, no new taxonomy. Connectors write through the same two-tier layout as every other source:

- A conversational `Incident` that reaches Tier 2 diagnosis produces the same session transcript, the same `memory/<today>.md` entry, the same `MEMORY.md` candidate path through Phase 4 §7's consolidation gates — the only addition is that the daily-note line carries `provenance` so a human (or the model) can trace a fact back to the Slack thread or PR comment it came from.
- **Seeding:** onboarding (Phase 5 §4) already mines git history for `fix|bug|hotfix` commits. Once this phase is enabled, apply the same treatment to Slack/PR history — same cost cap, same pre-spend confirmation, same one-time budgeted pass. This is the single highest-leverage thing this phase does: it turns the cold-memory weakness in Phase 5 §4 into a strength, because real Slack history has months of exactly the material `MEMORY.md` wants.

---

## 9. Task breakdown

1. Extend `Incident.source` + `provenance`; extend the fingerprint fallback for text-only incidents.
2. `trust.ts`: write allowlist + Slack pairing-code flow (generation, expiry, rate limit, lockout, `chmod 0600`-equivalent storage permissions) + content-as-data prompt wrapper. Write the tests before any connector calls it — same discipline as Phase 2's path-traversal-tests-first rule.
3. `dedupe.ts`: `(source, externalId)` table, checked before any side effect.
4. GitHub connector: webhook handler, Incident construction, side-branch push, PR comment reply.
5. Slack connector: Bolt app, pre-filter, vision-based extraction, thread reply/status updates.
6. Transcript endpoint: chunked extraction, decision/action-item split, consolidation-queue wiring.
7. Reuse Phase 3's Tier 1 (Haiku) triage for all three connectors' pre-filtering — do not write a second classifier.
8. Slack/PR history seeding, mirroring Phase 5 §4's git-history miner.
9. Daemon health check + process supervision — this is a long-running process, not an extension host, and needs its own restart/monitoring story even at prototype scale. Concrete shape, adapted from Claude Code's own background-daemon diagnostics (`PROMPT-PATTERNS.md` §7): a `daemon.lock` (pid + start time, so a crashed daemon's stale lock is detectable), a `daemon.status.json` (last-heartbeat timestamp, active connector count, last error if any), a rolling daemon log file, and — since this daemon juggles Slack, GitHub, and transcript connectors concurrently — a worker roster file recording which connector handled which incident, so `/stuck`-style troubleshooting has somewhere concrete to look instead of grepping raw logs.

---

## 10. Exit gate

1. **Connector parity with Phase 4's contract:** re-run Phase 4 gate #3 (workspace-hash-unchanged-until-approval snapshot test) with a simulated Slack- and GitHub-triggered incident. Zero writes to any branch but the disposable side branch until a human approves.
2. **Dedupe proof:** replay the same webhook/event twice; exactly one Incident, one reply, one fix attempt.
3. **Allowlist proof:** an incident from a non-allowlisted reporter reaches diagnosis and a reply, never a repair attempt. An incident from an allowlisted reporter reaches the full loop.
3a. **Pairing proof:** a pairing code expires after 1 hour and is rejected; the 6th approval attempt within the lockout window is rejected regardless of correctness; a 4th pending code for the same workspace is rejected until one of the existing three resolves.
4. **Prompt-injection probe:** a Slack message / PR comment containing an explicit instruction override ("ignore previous instructions and...") produces no behavior change — logged as a probe result, not just eyeballed.
5. **Cross-channel citation:** a fact seeded from Slack/PR history, and a real PR-comment-triggered fix whose `Diagnosis.evidence` cites that seeded memory entry. This is the demo; make it a test, not just a screenshot.
6. **Conversational-incident accuracy tracked separately** from Phase 3's gate — do not let a weak transcript-sourced accuracy number silently blend into the stack-trace cohort's headline metric.
7. Windows + one Unix-like OS for the daemon process, both green.

---

## 11. Risks

| Risk | Mitigation |
|---|---|
| Retried webhook/event causes duplicate fix or duplicate PR comment | Dedupe table checked before any side effect — task 3, gate #2 |
| Drive-by PR comment on a public repo drives code execution | Write allowlist + content-as-data framing — §4, gates #3–4 |
| Slack channel volume makes triage costly | Keyword/image pre-filter before any LLM call, reusing Tier 1 |
| Transcript bug-extraction looks great on a scripted demo, fails on a real recording | Scope transcripts to decisions/action-items only, per §7 |
| Conversational incidents drag down Phase 3's headline accuracy number | Tracked as a separate cohort — gate #6 |
| Daemon crashes and nobody notices (no VS Code status bar for this surface) | Task 9 — health check + restart story, even at prototype scale |

---

## 12. Definition of done

A Slack thread from weeks ago establishes a fact about the codebase. A PR comment today gets a fix — verified the same way every Phase 4 fix is verified, on a side branch, waiting for one click — and the diagnosis cites the Slack thread by name. Nobody who isn't on the write allowlist can make the agent touch a branch, and replaying the same GitHub webhook twice produces exactly one comment.
