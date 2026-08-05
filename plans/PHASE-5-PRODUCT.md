# Phase 5 — Product Hardening, Privacy & Distribution

**Goal:** Turn a working prototype into something a stranger installs, trusts with their codebase, and keeps.

**Prerequisite:** Phase 4 gate green.

This is the phase people skip and the reason most hackathon projects never become products. It's also where the startup-viability questions get answered honestly rather than optimistically.

---

## 1. Privacy & security

This product reads source code, terminal output, and environment files, and sends selected slices to a third-party API. That has to be defensible in one paragraph to a security reviewer, or enterprise adoption is dead on arrival.

### Data boundary — write it down and enforce it in tests

| Data | Stays local | Sent to API | Never leaves the machine |
|---|---|---|---|
| Full source tree | ✅ | Only files the agent explicitly reads | — |
| `.env` values | ✅ | ❌ redacted at capture | ✅ |
| Terminal output | ✅ | Redacted excerpt only | — |
| `.omni/` memory | ✅ | Bootstrap slice + retrieved chunks | — |
| Screenshots | ✅ | Only when attached, downsampled | — |
| Telemetry | ✅ | Opt-in only, no code content | — |
| Slack/PR/transcript content (Phase 6) | ✅ | Redacted excerpt only, same as terminal output | — |

- **Redaction was built at capture time in Phase 1.** Here, add an *egress* assertion: a middleware that scans every outbound request body against the secret patterns and throws before the request leaves. Belt and braces — a redaction bug at capture must not become a leak.
- **`.omni/` git-ignored by default.** Add to `.gitignore` on first run. Provide `Omni: Share Team Memory` which un-ignores `MEMORY.md` and `USER.md` only — never `sessions/`, never `index.sqlite`, never `incidents.sqlite`. Sessions contain raw excerpts; they are the leak vector.
- **API key in `SecretStorage`.** Never settings JSON, never a dotfile, never logged. Assert the key string never appears in any log output.
- **A visible kill switch.** One command that stops all capture and all outbound traffic immediately. People need to be able to say "not during this call."
- **Purge command.** `Omni: Delete All Memory` — removes `.omni/` entirely, with confirmation. GDPR/CCPA hygiene, and it's the thing that makes people willing to try it at all.

### Threat model to document
- Prompt injection via source code or dependency contents → the agent has no write tools in Phase 3, and Phase 4's writes are sandboxed and human-approved. State this explicitly; it's a genuine strength of the architecture.
- Model-supplied paths → validated in Phase 2.
- Command execution → allowlist, not blocklist.
- **Untrusted multi-channel input (Phase 6)** → once a Slack message or PR comment can trigger a fix attempt, that message is attacker-controlled input, not a trusted operator. Enforced by a write-allowlist and content-is-data-not-instruction prompting, detailed in `PHASE-6-INTEGRATION.md` §4.

---

## 2. Packaging & distribution

- Bundle with esbuild; keep the `.vsix` under ~15 MB. Native `better-sqlite3` needs per-platform prebuilds — either ship platform-specific `.vsix` targets or evaluate `node:sqlite` if the runtime version allows, which removes the native dependency entirely.
- The local embedding model is the other size problem. Options: lazy-download on first use with a progress indicator (preferred), or a quantized model bundled directly. Do not ship a 400 MB extension.
- Marketplace listing: publisher account, icon, an animated GIF of the second-run instant resolution (that's the demo — not the first run), README, changelog, `LICENSE`.
- Version with semver from 0.1.0. Changelog from commit one.
- CI: build, test, package, publish on tag.

---

## 3. Settings & configuration

Keep it short. Every setting is a support burden.

| Setting | Default | Why exposed |
|---|---|---|
| `omni.enabled` | `true` | Kill switch |
| `omni.autoCapture` | `true` | Some people want manual only |
| `omni.model.workhorse` | `claude-sonnet-5` | Upgrade path without a release |
| `omni.model.triage` | `claude-haiku-4-5` | Same |
| `omni.budget.perIncidentUsd` | `0.50` | Hard abort ceiling |
| `omni.budget.monthlyUsd` | `25` | Warn at 80%, stop at 100% |
| `omni.memory.retentionDays` | `365` | Sessions pruning |
| `omni.browser.enabled` | auto | CDP bridge |
| `omni.telemetry` | `false` | Opt-in |
| `omni.integrations.slack.enabled` | `false` | Opt-in; requires bot token in `SecretStorage` |
| `omni.integrations.slack.channels` | `[]` | Allowlisted channel IDs for ambient (non-mention) listening. Empty means the bot only responds to direct `@mentions`, nowhere else. Bot membership in a channel is a Slack-level precondition for receiving events at all — this list is a second, independent gate on top; being invited to a channel doesn't make it eligible for ingestion by itself. |
| `omni.integrations.slack.sweepIntervalMs` | `21600000` (6h) | Background decision-mining sweep of allowlisted channels — see `PHASE-6-INTEGRATION.md` §6a |
| `omni.integrations.slack.sweepBatchSize` | `200` | Messages per sweep; a capped backlog resumes on the next run rather than blocking on catch-up |
| `omni.integrations.github.enabled` | `false` | Opt-in; requires PAT/App key in `SecretStorage` |
| `omni.integrations.writeAllowlist` | `[]` | Who may trigger a fix (not just a diagnosis) via a connector — empty means read-only. Populated by GitHub's native `author_association` and, for Slack, by the pairing-approval flow in `PHASE-6-INTEGRATION.md` §4 — an admin can audit or revoke here, but pairing is the intended way in, not hand-editing this array. |

The two budget settings matter more than they look. A dev tool that can spend unbounded money will be uninstalled by exactly the cautious engineers you most want as users.

---

## 4. Onboarding — solving the cold-memory problem

Phase 2's honest weakness: retrieval is mediocre for the first couple of weeks because memory is empty. Fix it at onboarding rather than hoping.

**Seed memory on first run** (one-time, budgeted, user-triggered):
1. Read `README`, `CONTRIBUTING`, `ARCHITECTURE` docs if present → seed `MEMORY.md` with project structure facts.
2. Read the last ~50 commit messages → extract recurring problem areas.
3. Scan for existing test suites, build commands, framework versions → seed the `ProjectProfile` facts.
4. **Mine closed bugs from git history:** find commits whose messages match `fix|bug|hotfix|revert`, extract the diff and message, and seed episodic entries. This is the highest-leverage seeding step — it gives the agent real prior failures on day zero, for a few cents.
5. **Mine Slack/PR history, if Phase 6 is enabled:** same treatment as step 4 — pull threads matching bug-report patterns from a chosen channel and closed PR comments, extract symptom + resolution, seed daily-note entries. Same cost cap, same pre-spend confirmation. In practice this is the single highest-leverage seeding step available, because months of real team debugging conversation already exist and git history alone only captures the commit, not the reasoning behind it.

Cap the whole seeding pass at a stated cost (show it, ask before spending). Show what was learned afterwards so the user sees value before they've hit a single bug.

---

## 5. Observability

- **Cost dashboard:** per-incident, per-day, month-to-date against budget. Tier breakdown (0/1/2). This is a feature, not instrumentation.
- **Memory health panel:** `MEMORY.md` line count vs budget, index size, chunk count, tier-0 hit rate over time, consolidation promote/reject counts. The tier-0 hit-rate curve rising over weeks is the single most persuasive artifact this product can produce — for users and for investors.
- **Local structured logs** with a redaction pass. `Omni: Export Diagnostics Bundle` for bug reports — with an explicit preview of what's included before it's written.
- Telemetry (opt-in): anonymous counters only — incident kinds, fix rate, tier distribution, error classes. **Never** code, paths, messages, or memory content.

---

## 6. Regression & eval infrastructure

`packages/evals` graduates from a benchmark script to permanent infrastructure. The infrastructure lives here; the full evaluation spec — per-subsystem metrics, hallucination-rate measurement, procedural-memory and memory-quality scoring, the end-to-end pipeline metric, and exact regression thresholds — is `PHASE-7-EVALUATION.md`, which this infrastructure runs.

- **Corpus:** the 16 seeded bugs, plus ≥20 real bugs mined from your own git history (`bug.json` for each), plus every bug the agent fails on in real use — captured as a fixture with one command (`Omni: Save as Eval Fixture`, Phase 7 §9).
- **Nightly CI run:** the full Phase 7 metric suite. Fail the build on regression beyond the Phase 7 §8 thresholds.
- **Model-upgrade harness:** swap the model ID, re-run the corpus, diff the report. When the next Claude model ships, upgrading becomes an afternoon with evidence instead of a leap of faith. Given the pace of model releases, this pays for itself within two months.
- **Prompt-change harness:** same, for system-prompt edits. Prompt changes are code changes and deserve the same gate.

---

## 7. The startup path

Order matters — each step depends on the previous one being real.

**v1 (this plan):** solo developer, local memory, VS Code, JS/TS + Python.

**v1.1 — Regression-test-first.** When no test covers the buggy path, generate a failing test that reproduces the bug, *then* fix, and show both. This converts "unverified" outcomes into verified ones and is the most requested thing you'll hear.

**v1.2 — Team memory.** `MEMORY.md` and `USER.md` committed and shared. A merge strategy for `MEMORY.md` (it's line-oriented, so union-merge with dedupe on promote is tractable). The pitch — *"your team's debugging knowledge as a reviewable file in your repo"* — is the strongest version of this product and the one worth building toward.

**v1.3 — CI mode.** The core doesn't import `vscode` (enforced since Phase 1), so a CLI that diagnoses a failing CI build and comments a verified patch on the PR is genuinely a small amount of new code. This is where it stops being a developer tool and becomes infrastructure. This capability is specified and built as `PHASE-6-INTEGRATION.md` rather than deferred — it depends only on Phases 1–4 being green, not on v1.1/v1.2 having shipped, so it can land alongside v1 rather than after it.

**v2 — Cross-repo / org memory.** Multi-tenant, per-repo isolation, org-level pattern sharing. Where the business is, and where the privacy engineering gets serious.

### Explicitly out of scope: ML artifact and checkpoint versioning

Worth stating deliberately rather than leaving as a silent omission, because it will come up: this product does not manage large binary artifacts (multi-GB model weights), long-running training-job checkpoints, or bulk generated-output versioning (thousands of images). Those are real engineering problems — Git chokes on large binaries and needs LFS/artifact storage, a training run's progress isn't restorable by restoring code, and finding "the checkpoint where inference crossed 80 FPS" needs indexed metadata that plain Git can't provide — but they belong to an ML experiment-tracking product (closer to DVC or Weights & Biases), not to a JS/TS + Python web/API debugging tool. Taking them on would contradict the Phase 1 target-scope decision and dilute the pitch in §7 above.

The one idea from that space worth having already taken: the "Git can't answer 'which version got inference above 80 FPS'" observation is exactly why Phase 2 built `index.sqlite` as queryable metadata instead of relying on `git log`/grep — see Phase 2 §5's "Why indexed metadata, not `git log` / grep." Same underlying lesson, applied to incidents and fixes instead of training checkpoints.

### Positioning
Lead with **"the memory outlives the session, the model, and the employee — and it's a file you can read."** Do not lead with "AI that sees your screen"; that's table stakes now and invites an unflattering comparison. The wedge is durability and auditability, which no vendor-owned memory offers.

Multi-channel ingestion (Slack, PR comments, meeting notes — Phase 6) is in service of that same pitch, not a separate feature. Don't lead with "we integrate with Slack and GitHub" — every competitor does. Lead with what ends up durably in `MEMORY.md` because of it, and that a PR fix can cite a decision from a meeting three months ago.

**Memory interoperability is a real, checkable claim, not just a resemblance.** `MEMORY.md` / `USER.md` aren't only "OpenClaw-inspired" — Nous Research's Hermes Agent ships migration tooling that imports these exact filenames from OpenClaw. That makes "compatible with the emerging OpenClaw/Hermes memory convention" a claim a technical reviewer can verify by opening the file, not marketing language. Don't build an import/export command for this in v1 — it's cheap precisely because the format already matches, so it's a natural v1.2+ addition (alongside team-memory merge) once there's a real user asking for it, not before.

### Naming
"Omniscient Debugger" is a working title — it overpromises (nothing is omniscient) and it's hard to say. Consider something oriented on memory rather than sight. Decide before the Marketplace listing, because renaming after publish costs you the install base.

---

## 8. Exit gate

1. Fresh-machine install on Windows and one Unix-like OS: install `.vsix`, add API key, seed memory, diagnose and fix a bug — **without reading any documentation beyond the README.** Watch someone else do this and don't help.
2. Egress test: a project with 20 planted secrets produces zero secrets in any captured outbound request body across a full diagnose-and-fix run.
3. Budget test: setting `perIncidentUsd` to `0.05` causes a clean, explained abort — not a crash, not a silent partial result.
4. Purge test: `Delete All Memory` leaves no trace; the extension recovers and works on the next incident.
5. Kill switch halts all capture and all network traffic within one second, verified by a network monitor.
6. Nightly eval CI green for 7 consecutive days with no manual intervention.
7. Model-upgrade harness demonstrated: swap to a different model ID, get a full comparative report, revert.
8. Marketplace listing published (unlisted is fine) and installable by URL.
9. Cold-start value: on a repo the agent has never seen, seeding runs under a stated cost and the first real incident resolves correctly.
10. **Seven-day soak on your own daily work.** Log every false positive, every wrong diagnosis, and every rejected patch. Fewer than 3 false positives per day and a subjectively positive experience. If you personally don't want to keep it installed, no gate above matters.

---

## 9. Risks

| Risk | Mitigation |
|---|---|
| `.vsix` too large (native deps + embedding model) | Lazy-download model; evaluate `node:sqlite`; platform-targeted builds |
| Native module breaks on some platform | Platform matrix in CI; graceful degradation to FTS5-only if vectors fail to load |
| Users distrust sending code to an API | The data-boundary table, the kill switch, the purge command, and the opt-in-only telemetry — all documented in the README's first screen |
| Model deprecation | Model-upgrade harness (§6) makes this routine rather than an emergency |
| Marketplace rejection | Read the publishing guidelines before building the listing, not after |
| The agent is simply not good enough to keep installed | Gate #10 is the real gate. Everything else is process; this is the product. |

---

## 10. Definition of done

A developer you've never met installs it, pastes an API key, and within ten minutes has a verified fix applied to their own codebase — and three weeks later opens `MEMORY.md` and finds it worth reading.
