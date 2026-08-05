# Phase 2 — The Memory Substrate

**Goal:** Build the persistent, file-first memory system that makes this product defensible. Markdown is the source of truth; the index is disposable; the model mutates memory through Anthropic's memory tool.

**Why this is the most important phase:** Phase 3's agent is table stakes — anyone can wire a tool loop. This phase is the moat. Budget the most time here, and resist the urge to skip to the fun part.

**Prerequisite:** Phase 1 gate green. You have `Incident` objects with stable fingerprints.

---

## 1. Correcting the record first

The widely-circulated "OpenClaw uses six kinds of memory (working / episodic / semantic / procedural / user_profile / codebase_schema)" is **fabricated**. It's a generic cognitive-architecture taxonomy that an LLM invented and attributed to OpenClaw. Do not build that.

The real design, which is better because it's simpler:

- **Two tiers, not six:** a small curated durable layer, and an append-only daily log.
- **Files are canonical; the vector index is explicitly *not* the source of truth.**
- **Progressive disclosure is the core mechanic** — most memory is indexed but never injected.
- **Consolidation is a scored background sweep**, not a "write everything down" reflex.

That's it. Four ideas. Everything below is implementation.

---

## 2. On-disk layout

```
<workspace>/.omni/
├── MEMORY.md                  curated durable facts and standing decisions
├── USER.md                    stable preferences, as dated directives
├── PROCEDURES.md              reusable fix strategies — see §2a
├── DREAMS.md                  consolidation sweep output, for human review
├── memory/
│   ├── 2026-08-04.md          today
│   ├── 2026-08-03.md          yesterday
│   └── 2026-08-03-auth-refactor.md   optional slugged variant
├── sessions/
│   └── 2026-08-04-null-deref-dashboard.md
├── index.sqlite               FTS5 + vectors. Derived. Deletable.
└── incidents.sqlite           from Phase 1
```

### What goes where

| File | Contains | Does NOT contain |
|---|---|---|
| `MEMORY.md` | Durable non-profile facts: "auth tokens refresh via `client.ts:refreshToken`, not the interceptor"; "`useData` still doesn't handle 401". Standing decisions. | Transcripts. Session narration. Anything with a date-bounded lifetime. |
| `USER.md` | Imperative directives with `observed:` date and `status: active \| superseded`: "Prefers functional components. Always runs lint before committing. Consistently forgets to clear cache — remind." | Facts about the codebase. |
| `PROCEDURES.md` | Generalized *strategies*, not facts: "Symptom: `useEffect` infinite loop. Check the dependency array first; if deps look stable, check identity — an inline `{}`/`[]` literal reads as changed every render." Populated by Phase 4's repair loop, not by this phase. | Facts about *this* codebase's specific state. One-off fixes that never repeated. |
| `memory/YYYY-MM-DD.md` | Working notes, hypotheses, intermediate findings, what was tried and failed. Also where low-confidence incidents from Slack/meeting connectors (Phase 6) land before they're triaged. | Anything that should survive a month. |
| `sessions/*.md` | Full incident transcripts with an LLM-generated descriptive slug (see below). | Nothing — this is the archive. |
| `DREAMS.md` | What the consolidation sweep promoted and why, so a human can audit it. | Anything the model reads back. Write-only for review. |

### 2a. Procedural memory — why this isn't the six-layer taxonomy again

§1 just rejected a fabricated six-tier memory taxonomy and said "two tiers, not six." Adding `PROCEDURES.md` looks like backsliding — it isn't, and the distinction matters enough to state precisely.

The two-tier structure is about **lifetime and disclosure**: curated-and-always-loaded vs. logged-and-searched-on-demand. `PROCEDURES.md` doesn't add a third lifetime tier — it lives in the curated tier, loaded the same way `MEMORY.md` is. What it adds is a second **content type** within that tier: `MEMORY.md` holds declarative facts about *this* codebase ("X calls Y"); `PROCEDURES.md` holds procedural strategies that generalize *across* codebases with the same symptom class ("for this kind of bug, check this first"). Keeping them in separate files, not separate sections of one file, matters for retrieval — a fact and a strategy answer different question shapes, and mixing them degrades both.

**Population is stricter than `MEMORY.md`'s, on purpose.** A fact earns promotion by being *recalled* repeatedly (Phase 2 §7's three gates). A procedure earns promotion by *working* repeatedly on genuinely different bugs — the gate lives in Phase 4 §7, not here, because only the repair loop knows whether a strategy actually fixed something. This phase owns the file format and its retrieval integration only.

---

## 3. Bootstrap: what actually enters the prompt

This is progressive disclosure, and it is the whole trick.

**Injected on every session start:**
- `USER.md` — dedicated small budget (~800 tokens)
- `MEMORY.md` — bootstrap budget (~4000 tokens)
- `memory/<today>.md` and `memory/<yesterday>.md` — combined budget (~3000 tokens)

**Indexed but NOT injected:** everything else — older daily notes, all sessions, and `PROCEDURES.md`. Reachable only via `memory_search` / `memory_get`. `PROCEDURES.md` is deliberately excluded from bootstrap even though it's curated: most incidents won't match any stored strategy, and injecting the whole file on every turn taxes every incident to benefit only the ones with a match. Phase 3's Tier 1 (Haiku) triage step queries it explicitly as part of triage, so the cost is paid only when it might pay off.

### The truncation rule (get this exactly right)

If `MEMORY.md` exceeds its bootstrap budget:
- **Keep the file intact on disk.**
- Truncate only the copy injected into context.
- Emit a warning surfaced in the UI: "MEMORY.md exceeds budget — redistribute into daily notes or raise the limit."

Truncating on disk would be silent data loss. Truncating in-context is a *signal to the human*. This distinction is the difference between a memory system and a memory leak.

### Budget enforcement
Use `client.messages.count_tokens` against `claude-sonnet-5` to measure — **never a character heuristic, never `tiktoken`**. Sonnet 5's tokenizer produces ~30% more tokens than Sonnet 4.6 for identical text, so any inherited estimate is wrong.

---

## 4. The memory tool integration

The model reads and writes memory through Anthropic's client-executed memory tool. We implement the backend; the API drives the loop.

```ts
// packages/core/src/memory/tool.ts
import { betaMemoryTool, type MemoryToolHandlers }
  from "@anthropic-ai/sdk/helpers/beta/memory";
```

Declared as `{ type: "memory_20250818", name: "memory" }`. Commands to implement: `view`, `create`, `str_replace`, `insert`, `delete`, `rename`.

### Security requirement — non-negotiable

`path` in every command is **untrusted model output**. Before any filesystem call:

1. Resolve the path to canonical form.
2. Assert it remains inside `.omni/`.
3. Reject `..`, symlinks escaping the root, absolute paths, and URL-encoded traversal (`%2e%2e%2f`).
4. Never pass the raw `path` to `fs` directly.

Write the traversal tests before the handlers. This is the one bug in this phase that is a CVE rather than an annoyance.

### Structural invariants the handlers enforce
- `create` on `MEMORY.md` when it would exceed 2× budget → reject with guidance to write to the daily note instead.
- `delete` on `MEMORY.md` / `USER.md` / `PROCEDURES.md` → always rejected. The model may edit, never remove.
- **Every mutation is journaled write-ahead** (path, command, timestamp, before-hash, after-hash) to `index.sqlite` — the journal entry is written and fsynced *before* the filesystem mutation is attempted, not after. This gives you audit, rollback, and a debugging trail when the model does something strange, and it's also the crash-safety mechanism: if the process dies mid-mutation, the journal entry exists but the after-hash doesn't match the file's actual state. On next activation, a reconciliation pass compares every journal entry's after-hash against the real file and **surfaces** any mismatch as a "memory write may be incomplete — check `<file>`" warning rather than silently trusting either side. This is deliberately conservative: a half-written Markdown file is recoverable by a human in seconds; a silently-corrupted `MEMORY.md` that nobody notices is not.

---

## 5. Indexing pipeline

**Watch → Chunk → Embed → Index.** A file watcher on `.omni/**/*.md` triggers reindex of changed files only.

### Chunking
- **Line-aware and heading-aware.** Split on Markdown headings so a heading and its body stay together; a "Redis configuration" section must not be split across two vectors.
- Target ~400 tokens (~1600 chars) per chunk, **80-token overlap** between consecutive chunks.
- SHA-256 each chunk's normalized content. Identical content is never re-embedded — this is the single biggest cost saver.
- **Chunk ID encodes the embedding model version.** `<fileId>:<ordinal>:<modelVersion>:<sha256[:16]>`. Upgrading the embedding model automatically invalidates and re-embeds affected chunks instead of silently mixing incompatible vector spaces.

### Embeddings
Put this behind an interface from day one:

```ts
interface Embedder {
  readonly modelVersion: string;
  readonly dimensions: number;
  embed(texts: string[]): Promise<Float32Array[]>;
}
```

Default implementation: a **local** model (e.g. a small sentence-transformer via ONNX Runtime, or `transformers.js`). Rationale: retrieval runs on every turn, and per-query embedding API cost would dominate the budget. Keep a remote implementation available but unused.

### Storage
- `better-sqlite3` with FTS5 for the lexical half.
- Vectors: `sqlite-vec` extension, or a flat `Float32Array` blob column with in-process cosine scan. At the scale of one repo's memory (thousands of chunks, not millions), a brute-force scan is genuinely fine and removes a dependency. Measure before optimizing.

### Why indexed metadata, not `git log` / grep

It's tempting to skip the index and just shell out to `git log` or grep the Markdown files directly — for a single lookup that's fine, but it can't answer the questions that make the memory substrate valuable as it accumulates. With hundreds of incidents on disk, a user (or the agent itself) needs to ask things like:

- "Find every incident whose root cause was in `auth.ts`."
- "Which verified fixes touched `useData` in the last month?"
- "What's our average cost per diagnosed incident this week, and is it trending down?"

None of these are answerable by scanning files or parsing `git log` output — they need structured, queryable fields (`primaryLocation.file`, `verificationStatus`, `costUsd`, `capturedAt`) indexed alongside the text. This is the concrete reason `index.sqlite` exists as more than a search cache: it's the metadata layer that makes the memory substrate answerable, not just greppable. Make sure the schema keeps these fields indexed as columns, not buried in a JSON blob — a query like the second example above needs to be a real `WHERE` clause, not a full-table scan with JS-side filtering.

---

## 6. Retrieval: hybrid weighted fusion

```
score = 0.70 × vectorSimilarity + 0.30 × normalizedBM25
```

- BM25 ranks normalized to `[0,1]` before fusion, or the scales don't compose.
- The 70/30 split is OpenClaw's tested default. **Make it configurable, ship it at 70/30, and change it only with benchmark evidence.**
- Return top-K (default 3) chunks, each truncated to ~200 chars in the search result, with the full content available on demand via `memory_get`. This keeps `memory_search` cheap enough to call liberally.

### Why hybrid rather than pure vectors
The lexical half is not a legacy fallback — it's what makes error codes work. `TS2345`, `ECONNREFUSED`, `useData`, a specific commit SHA: vectors are mediocre at exact-token matching and BM25 is excellent. Debugging is *unusually* full of exact tokens. If anything, consider raising the BM25 weight for this domain and letting the benchmark decide.

### Session slug generation

A cheap Tier-1 (Haiku) call, adapted from Claude Code's own session-title-generator prompt (`PROMPT-PATTERNS.md` §4): given the incident's message and root cause, return `{ "title": "<≤6 words, sentence case>", "slug": "<≤4 words, kebab-case>" }` — `title` becomes the human-readable line in the daily note and `DREAMS.md`, `slug` becomes both the session filename (`sessions/<date>-<slug>.md`) and, when Phase 4 pushes a fix branch, the branch's descriptive suffix (`omni/fix-<slug>`, not a raw incident ID — a PR list of `omni/fix-null-deref-dashboard` and `omni/fix-missing-await-orders` is legible at a glance; a list of `omni/fix-a3f9e21c` is not). One generator, two consumers — Phase 4 §6 reuses this instead of generating its own branch name separately.

### Fingerprint fast path
Before any semantic search: look up the incident's `fingerprint` directly. An exact fingerprint hit means we have seen this precise bug before and can return the prior resolution with near-zero cost. **This path is what makes repeat bugs feel like magic and cost nothing.** Instrument its hit rate — it's a headline metric.

### Procedural lookups
`PROCEDURES.md` is chunked and indexed exactly like everything else — no special-cased retrieval path. What's different is *who* queries it and *when*: Phase 3's Tier 1 (Haiku) triage step runs one `memory_search` against it as part of triage, using the incident's `kind` and normalized message as the query, and — if it finds a confident match — passes the retrieved strategy into Tier 2's context as a hint, not an instruction. Sonnet 5 still has to verify the strategy applies; a hint that turns out to be wrong for this specific bug should show up in `Diagnosis.ruledOut`, the same as any other rejected hypothesis.

---

## 7. Consolidation ("dreaming")

A background sweep, not a per-turn write. Runs on session end and on an idle timer.

**Pipeline:** collect short-term recall signals → score candidates → apply gates → promote survivors to `MEMORY.md` → log the decision to `DREAMS.md`.

Three gates, all must pass:

| Gate | Test | Rationale |
|---|---|---|
| **Score** | Candidate's own importance rating above threshold | Filters trivia |
| **Recall frequency** | Retrieved ≥N times across distinct sessions | A fact nobody needed isn't durable knowledge |
| **Query diversity** | Retrieved by ≥M *distinct* queries | Guards against one loop repeatedly hitting the same chunk and faking importance |

Promotion writes a compact one-line fact into `MEMORY.md`, **deduplicating against existing entries** (embed the candidate, reject if cosine > 0.92 against an existing line — update that line instead of appending). Without dedupe, `MEMORY.md` degenerates into fifty phrasings of the same fact within a month.

**Memory Poisoning guardrail (`GUARDRAILS.md` §3):** a promotion candidate must carry an explicit link to a verified outcome — a completed fix, a `CONFIRMED` diagnosis evidence item, a session result — not retrieval frequency alone. This matters most for Phase 6-sourced candidates (Slack, meeting transcripts): high retrieval frequency was never sufficient on its own, but making the evidence link an explicit, checked field rather than an implicit byproduct of the three gates closes the gap a repeated-but-unverified post could otherwise slip through.

`DREAMS.md` records every promote/reject with the reason. Humans should be able to read it and say "no, that's wrong" — and the product should let them delete the entry.

Phase 6's connectors write through this exact pipeline — a fact mined from Slack or extracted from a meeting transcript goes through the same three gates and the same dedupe-on-promote. No connector writes to `MEMORY.md` directly.

---

## 8. Pre-compaction flush

Long diagnosis sessions will approach the context ceiling. Before history is compacted, durable findings must reach disk.

**Threshold:** compute against the model's actual window. For Sonnet 5's 1M window, reserve generously and trigger the flush at roughly 85% of the working budget you've allotted the session (not of the full 1M — most sessions should never get near it).

**Mechanism:** inject a silent turn instructing the model to write anything durable to memory now, because history is about to be summarized. The model replies `NO_REPLY` when nothing warrants saving — and it will, most of the time. Do not treat `NO_REPLY` as a failure.

**Summary structure**, when compaction itself needs to produce a continuation summary (distinct from the memory-write flush above — this is what lets the *next* turn resume the same diagnosis mid-investigation, not what gets persisted to disk): adapt Claude Code's own five-part compaction structure (`PROMPT-PATTERNS.md` §17) to the diagnosis domain rather than inventing a new one — **Incident Overview** (the symptom, the fingerprint, what "solved" looks like), **Current State** (which angles from Phase 3's multi-angle investigation have run, what each found), **Discoveries** (hypotheses ruled out and why — this *is* `Diagnosis.ruledOut`, so the summary can just reference it rather than restate it), **Next Steps** (which angle or verification step was mid-flight when compaction triggered), **Context to Preserve** (anything memory-search already surfaced that the next turn shouldn't re-fetch). Wrapped in the same delimiting the source uses — a `<summary>` block — so downstream parsing has one stable shape to look for.

**Then** apply context management:
- `context_management: { edits: [{ type: "clear_tool_uses_20250919" }] }` with beta `context-management-2025-06-27` — clears stale tool results.
- `context_management: { edits: [{ type: "compact_20260112" }] }` with beta `compact-2026-01-12` — summarizes when genuinely near the limit.

**Critical:** with compaction, append the **full `response.content`** to your message history, not just the extracted text. Compaction blocks must round-trip or the compaction state is silently lost and you re-process everything.

---

## 9. Task breakdown

1. **Layout + bootstrap loader.** File creation on first run (including empty `PROCEDURES.md`), budgets, truncate-into-context, count_tokens integration, warning surfacing.
2. **Memory tool handlers.** All six commands + path validation + write-ahead journal + reconciliation-on-activation pass. Traversal tests first.
3. **Chunker.** Heading-aware splitter, overlap, SHA-256, versioned chunk IDs. Property-test that concatenated chunks minus overlap reconstruct the source.
4. **Embedder interface + local implementation.** Warm-up on activation so the first query isn't slow.
5. **SQLite index.** FTS5 table, vector storage, migrations, full-rebuild command (`Omni: Rebuild Memory Index`) — because "delete the index, it's derived" must actually work.
6. **Hybrid search.** Fusion, normalization, top-K, fingerprint fast path.
7. **Consolidation sweep.** Scoring, three gates, dedupe-on-promote, `DREAMS.md` writer.
8. **Pre-compaction flush + context management wiring.**
9. **Harness CLI** (`packages/core`, runnable without VS Code): `omni-mem search "<q>"`, `omni-mem stats`, `omni-mem reindex`, `omni-mem consolidate`. You will use this constantly in Phase 3 debugging, and it proves the core is genuinely decoupled.

---

## 10. Exit gate

1. **Golden retrieval set.** Hand-author 40 `(query → expected chunk)` pairs across the fixture repos. Hybrid search achieves **recall@3 ≥ 0.85**. Record vector-only and BM25-only scores in the same run to prove hybrid beats both.
2. **Fingerprint fast path** returns the correct prior resolution for **100%** of exact repeat incidents from the Phase 1 fixtures.
3. **Budget test.** A `MEMORY.md` at 3× budget: file on disk is byte-identical after load, injected copy is within budget, warning is emitted.
3a. **Procedure retrieval test.** Seed `PROCEDURES.md` with 3 hand-written strategies; a `memory_search` for each matching symptom returns the right entry in the top-3, at the same hybrid ranking used for everything else.
4. **Path traversal suite.** 20 hostile paths (`../`, `..\\`, symlink escape, absolute, `%2e%2e%2f`, null byte, UNC path) — all rejected, zero filesystem access outside `.omni/`.
5. **Index is disposable.** Delete `index.sqlite`, run rebuild, retrieval results are identical. Automated.
6. **Chunk determinism.** Same input → same chunk IDs across runs and machines.
7. **Dedupe test.** Feed the consolidation sweep the same fact phrased 5 different ways; `MEMORY.md` contains exactly one line.
8. **Gate test.** A candidate retrieved 10× by a single repeated query is **rejected** by the query-diversity gate.
9. **Compaction round-trip.** A synthetic 200-turn session compacts without losing memory-tool state; `response.content` round-trip verified.
10. **Cost check.** Full reindex of a 5 MB memory corpus costs **$0** (local embeddings) and completes in < 60 s.
11. **Crash-safety test.** Kill the process between the journal write and the filesystem mutation; on restart, the reconciliation pass detects and surfaces the discrepancy without corrupting or silently "fixing" either side.
12. `PROCEDURES.md` retrieval: ensure it's indexed on first run and reachable via `memory_search` with the same hybrid ranking as everything else — no special-cased query path to maintain.

---

## 11. Risks

| Risk | Mitigation |
|---|---|
| `MEMORY.md` bloats until it's useless | Three gates + dedupe-on-promote + the budget warning. Monitor line count as a health metric. |
| Local embedding model too weak for code | Benchmark against the golden set early; the `Embedder` interface makes swapping cheap. Consider raising BM25 weight for this domain. |
| Index growth (~500 MB/yr) | Phase 5 adds retention + index compaction. Track size now so you have the data. |
| Embedding-model drift | Versioned chunk IDs handle it automatically. Test an upgrade path once, in this phase. |
| Cross-file concepts missed by per-chunk embedding | Heading-aware chunking mitigates; genuinely not solved. Document the limitation rather than pretending otherwise. |
| Model writes junk to memory | Every mutation journaled + `DREAMS.md` audit + user-deletable entries. Treat the model as an untrusted writer. |
| Process crash mid-mutation leaves `.omni/` and the index disagreeing | Write-ahead journal + reconciliation-on-activation (§4, gate #11) — surfaced to the human, never silently resolved either way. |
| `PROCEDURES.md` and `MEMORY.md` blur into each other over time | Distinct files, distinct promotion gates (§2a) — a fact-shaped entry landing in `PROCEDURES.md` is a review-time catch, not a structural possibility, since only Phase 4's repair loop writes to it. |

---

## 12. Definition of done

Delete `index.sqlite`, restart VS Code, ask "what do we know about auth token refresh in this repo?" — and get back the right lines from `MEMORY.md` and a three-week-old daily note, in under 200 ms, having spent nothing. Then open `MEMORY.md` in the editor and read it like a document a colleague wrote.
