# Phase 1 — Sensing: Extension Skeleton & Incident Capture

**Goal:** A VS Code extension that reliably notices your project broke and emits a normalized, structured `Incident` object. No AI, no memory, no fixing. Just perception.

**Why first:** Every later phase consumes `Incident`. If this schema is wrong or the capture is flaky, Phases 3 and 4 are built on sand. This phase is deliberately boring and deliberately thorough.

---

## 1. Scope

**In scope**
- Extension scaffold, build, packaging to `.vsix`
- Project detection (JS/TS vs Python vs both)
- Four signal sources: terminal output, diagnostics, task/test runs, browser console
- Error normalization into `Incident`
- Local SQLite store for incidents
- Manual "Capture what just broke" command

**Explicitly out of scope**
- Any API call to Anthropic
- Any memory file
- Any code modification
- Any screenshot analysis (capture only, no interpretation)

---

## 2. Architecture

```
packages/extension/           imports vscode
  src/activation.ts
  src/capture/
    terminal.ts               shell integration API → command + exit code + output
    diagnostics.ts            languages.onDidChangeDiagnostics
    tasks.ts                  tasks.onDidEndTaskProcess
    browser.ts                CDP bridge → console + network + screenshot
  src/ui/statusBar.ts
  src/commands.ts

packages/core/                MUST NOT import vscode
  src/incident/
    types.ts                  Incident, Signal, Frame, Evidence
    normalize.ts              raw signal → Incident
    parsers/
      node.ts                 V8 stack traces
      python.ts               CPython tracebacks
      vite.ts                 Vite/esbuild overlay errors
      pytest.ts               pytest failure blocks
      generic.ts              fallback heuristics
    fingerprint.ts            stable incident signature
  src/store/
    sqlite.ts                 better-sqlite3, migrations
  src/project/
    detect.ts                 package.json / pyproject.toml / go.mod → ProjectProfile
```

### The `Incident` schema (design this carefully — it's the spine)

```ts
interface Incident {
  id: string;                    // uuid
  fingerprint: string;           // stable hash; identical bugs collide on purpose
  capturedAt: string;            // ISO 8601
  source: 'terminal' | 'diagnostics' | 'task' | 'browser' | 'manual'
        | 'slack' | 'meet' | 'github_pr';   // Phase 6

  kind: 'runtime' | 'build' | 'test' | 'type' | 'lint' | 'network' | 'unknown';
  language: 'ts' | 'js' | 'python' | 'unknown';

  message: string;               // normalized, secrets already redacted
  rawExcerpt: string;            // bounded (≤8KB) verbatim slice, for evidence

  frames: Frame[];               // parsed stack, project-relative paths
  primaryLocation?: {            // best guess at "the file to look at"
    file: string; line: number; column?: number;
  };

  context: {
    command?: string;            // what was running
    exitCode?: number;
    gitSha?: string;
    gitDirty: boolean;
    branch?: string;
    recentlyEditedFiles: string[];  // last N files touched, most-recent first
    openEditors: string[];
  };

  attachments: Attachment[];     // screenshots, HAR slices, console dumps

  provenance?: {                 // set only for slack/meet/github_pr sources — Phase 6
    channel: string;             // slack channel id, PR url, or meeting id
    externalId: string;          // slack ts / PR comment id / transcript segment — dedupe key
    reporter: string;            // slack user, PR commenter, meeting speaker
  };
}
```

**Two fields carry disproportionate weight:**

- **`fingerprint`** — normalize the message (strip paths, numbers, memory addresses, UUIDs, timestamps), combine with the top project-owned stack frame, hash it. This is the join key against memory in Phase 2 and the reason repeat bugs resolve for free. Get this wrong and the whole memory story degrades to fuzzy search. Conversational incidents (Phase 6) have no stack frame to anchor on — their fingerprint is lower-confidence by construction, a hint for search rather than a ground-truth join key.
- **`context.recentlyEditedFiles`** — the single highest-signal cheap feature. Most bugs are in code touched in the last 10 minutes. Track it via `workspace.onDidSaveTextDocument`.

---

## 3. Task breakdown

### 1.1 Scaffold
- `yo code` or manual: TypeScript extension, esbuild bundling, `pnpm` workspace with `core` / `extension` / `evals`.
- ESLint + Prettier + `vitest`. CI on push.
- **Enforce the boundary now:** an ESLint rule (`no-restricted-imports`) banning `vscode` inside `packages/core`. This rule is load-bearing for Phase 5.
- Package to `.vsix`, install locally, confirm activation.

### 1.2 Project detection
- Walk workspace roots for `package.json`, `pyproject.toml`, `requirements.txt`, `setup.py`.
- Emit `ProjectProfile`: languages, package manager, detected test command, dev-server command, framework hints (Next/Vite/React/Flask/FastAPI/Django).
- Prefer reading declared scripts over guessing. When ambiguous, ask once and persist the answer to workspace state.

### 1.3 Terminal capture
- Use the **shell integration API** (`window.onDidEndTerminalShellExecution`) — it gives the command, exit code, and output stream cleanly. Do not screen-scrape the terminal buffer.
- Fall back to a wrapped `Pseudoterminal` for shells without integration; document the degradation.
- Trigger: non-zero exit code, or output matching known error signatures on a zero exit (dev servers often don't exit).

### 1.4 Diagnostics capture
- `languages.onDidChangeDiagnostics`, debounced ~800 ms.
- Only fire on severity `Error`. Ignore diagnostics in `node_modules`, `.venv`, `dist`, `build`.
- Debouncing matters: an unsaved half-typed file generates dozens of transient errors. Require the error to survive the debounce window *and* the file to be saved.

### 1.5 Task / test capture
- `tasks.onDidEndTaskProcess` for `npm test`, `pytest`, build tasks.
- Route the output into the matching parser (`pytest.ts` / vitest reporter output).

### 1.6 Browser signal bridge
- Optional but high value for web projects. Attach to the dev server via CDP (`--remote-debugging-port`) or a small injected script.
- Capture: uncaught exceptions, unhandled rejections, failed network requests (4xx/5xx), and a **downsampled screenshot (1080p max)** at the moment of failure.
- Keep this behind a setting, default on for detected web projects. It must degrade to nothing if unavailable — never block capture.

### 1.7 Parsers
Each parser: `(raw: string, profile: ProjectProfile) => ParsedError | null`. Try in order, first non-null wins, `generic.ts` last.
- `node.ts`: V8 stacks, source-map resolution back to `.ts` where a map exists.
- `python.ts`: CPython tracebacks including chained (`During handling of...`) and `SyntaxError` carets.
- `vite.ts`: Vite overlay / esbuild structured errors.
- `pytest.ts`: `FAILED` blocks, assertion diffs, collection errors.

Frames must be **project-relative** and flagged `isProjectOwned` (not in `node_modules`/`.venv`/stdlib). The first project-owned frame is the `primaryLocation`.

### 1.8 Redaction (do this here, not later)
A `redact()` pass runs on every string before it enters the store:
- API-key shapes (`sk-`, `ghp_`, `AKIA`, JWT triples), `.env` value patterns, connection strings with credentials, `Authorization:` headers, emails, absolute home-directory paths.
- Replace with typed placeholders (`<REDACTED:api_key>`) so the model still knows a key was *there*.
- **Rationale:** redacting at the boundary means no later phase can accidentally persist or transmit a secret. Retrofitting this in Phase 5 would require auditing every write path.

### 1.9 Store
- `better-sqlite3`, WAL mode, in `.omni/incidents.sqlite`.
- Tables: `incidents`, `attachments`, `signals`. Versioned migrations from commit one.
- Retention: keep raw signals 30 days, incidents indefinitely.

### 1.10 UI
- Status bar item: idle / capturing / N incidents today.
- Command: `Omni: Capture Last Failure` — manual trigger for when auto-capture misses.
- A tree view listing recent incidents with fingerprint grouping. This becomes the entry point for Phase 3's "Diagnose" action.

---

## 4. Test fixtures

Build `fixtures/` now — every later phase's benchmark depends on it.

- `fixtures/vite-react-broken/` — 8 seeded bugs: null deref on async data, missing key prop causing stale render, wrong env var name, off-by-one in a slice, unhandled 401, CSS class typo breaking layout, infinite `useEffect` loop, race between two fetches.
- `fixtures/fastapi-broken/` — 8 seeded bugs: unhandled `KeyError`, wrong Pydantic type, missing `await`, N+1 query, mutable default arg, timezone-naive datetime comparison, missing DB index causing timeout, circular import.

Each fixture bug: a `bug.json` recording the true root-cause file/line and a one-line description. **This file is the ground truth for Phases 3 and 4.** Write it while you still remember what you broke.

---

## 5. Exit gate

All must be true before starting Phase 2:

1. `.vsix` installs cleanly on a fresh VS Code profile on Windows and one Unix-like OS.
2. Running each of the 16 seeded fixture bugs produces exactly one `Incident`, with:
   - correct `kind` and `language`
   - `primaryLocation` matching the true root-cause file for **≥12 of 16** (75%)
   - identical `fingerprint` across repeated runs of the same bug (100%)
   - **different** fingerprints across all 16 bugs (no collisions)
3. Unit tests: every parser against ≥5 recorded real-world error samples each.
4. Redaction test: a fixture containing 10 planted secrets produces zero leaks into the store, verified by scanning the SQLite file.
5. Boundary test: CI fails if any file in `packages/core` imports `vscode`.
6. Debounce test: typing a syntax error and fixing it within 2 s produces zero incidents.
7. Manual soak: use the extension on a real project for one full working day. Log every false positive and every miss. **False positive rate < 1 per hour** — an agent that cries wolf gets uninstalled.

---

## 6. Risks

| Risk | Mitigation |
|---|---|
| Shell integration unavailable in the user's shell | Pseudoterminal fallback; detect and warn once, degrade quietly |
| Source maps missing → frames point at bundled output | Detect and record `sourceMapAvailable: false`; Phase 3 lowers confidence accordingly |
| Noisy dev servers producing constant warnings | Signature allowlist for "this is actually fine"; learn suppressions into memory in Phase 2 |
| Fingerprint too coarse (collides) or too fine (never matches) | Tune on the 16 fixtures; the gate tests both directions explicitly |
| CDP bridge fragile across frameworks | Ship it optional and non-blocking from day one |

---

## 7. Definition of done

You can break a fixture project, and within two seconds the tree view shows a correctly classified, correctly located, secret-free incident — every time, on both target languages, with no API key configured at all.
