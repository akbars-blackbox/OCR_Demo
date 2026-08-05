# Omni — Omniscient Debugger

A VS Code extension that watches your project break and records a normalized,
secret-free `Incident`. **Phase 1 is sensing only**: no API calls, no memory
files, no code modification. See [`plans/PLAN-00-OVERVIEW.md`](plans/PLAN-00-OVERVIEW.md)
for where this is going and [`plans/PHASE-1-SENSING.md`](plans/PHASE-1-SENSING.md)
for what this phase committed to.

---

## Quick start

```bash
npm install
npm run build
npm test
npm run gate          # the Phase 1 exit gate, as one command
```

To try it in a real editor:

```bash
npm run package
code --install-extension packages/extension/omni-debugger-0.1.0.vsix
```

Then break something. The `Omni Incidents` view appears in the Explorer, and the
`Omni` output channel logs every capture *and every skip with its reason* —
which is where the false-positive log for §5.7 comes from.

---

## Layout

```
packages/core/          no vscode import, ever (PLAN-00 §2)
  src/incident/         Incident schema, parsers, fingerprint, normalize
  src/capture/          debounce + capture-decision logic, kept host-free
  src/store/            SQLite, versioned migrations, retention
  src/project/          project detection
  src/redact.ts         the single redaction boundary
packages/extension/     the VS Code adapter: capture sources, UI, commands
fixtures/               two deliberately broken apps, 16 seeded bugs
scripts/                recorders for the fixture and sample corpora, exit gate
```

`packages/core` must never import `vscode`. That is enforced twice — an ESLint
`no-restricted-imports` rule and `packages/core/test/boundary.test.ts` — because
a rule enforced only by a linter stops being enforced the first time someone
skips the lint step.

---

## The corpora, and why they are generated

Two bodies of recorded output back the tests, and **neither is hand-written**:

- `fixtures/*/recorded/` — the 16 seeded bugs, produced by `npm run record:fixtures`
- `packages/core/test/samples/` — parser samples, produced by `npm run record:samples`

The ground truth beside them (`fixtures/*/bugs/*.json`,
`packages/core/test/samples/expected.json`) *is* hand-written, and that split is
the point. A hand-written "realistic" stack trace is written by someone who
already knows what the parser accepts, so it tests the parser against its own
assumptions and passes by construction. Generating the input and writing the
expectation by hand is the only arrangement where the test can fail for a real
reason.

It already has: writing the sample corpus surfaced five genuine defects that the
implementation's own tests would never have found — a Python frame ordering that
was documented but never implemented, `npm error` (npm 11's renamed prefix) going
unrecognised, monorepo task-runner line prefixes defeating anchored matches, a
`util.inspect`-form unhandled rejection reporting the wrong line as its message,
and a broken sentinel in the fingerprint normalizer that silently erased the very
error codes it was supposed to protect.

If a recording drifts, `node scripts/record-fixtures.mjs --check` says which line
and why. Re-record with `npm run record:fixtures` and read the diff — a changed
recording is a change in the world, not a chore.

---

## Deviations from `PHASE-1-SENSING.md`

Recorded here rather than left for someone to rediscover.

### `node-sqlite3-wasm` instead of `better-sqlite3` (§1.9)

better-sqlite3 is a native addon, and the VS Code extension host runs on
Electron's ABI rather than Node's. The prebuilt binaries npm installs are built
for Node and fail to load inside the extension; making it work means rebuilding
against Electron headers for every VS Code version we support — a recurring
compatibility burden on the one component whose failure mode is "the extension
does not activate".

`node-sqlite3-wasm` is SQLite compiled to WebAssembly: same synchronous API
shape, a real `.sqlite` file on disk (so the §5.4 leak scan still works by
scanning bytes), and no ABI to get wrong. The cost is that its VFS does not
implement WAL, so the journal mode falls back to `delete`. WAL matters for
concurrent writers; there is exactly one, the extension host.

The driver interface in `packages/core/src/store/driver.ts` keeps better-sqlite3
a drop-in, and `openDatabase` prefers it when it loads — which it does on plain
Node, so a future CLI or the Phase 6 daemon gets WAL for free.

### npm workspaces instead of pnpm (§1.1)

pnpm could not be enabled on the development machine (corepack needs
Administrator). The workspace layout, the boundary rule and the build are
unchanged; only the lockfile format differs.

### Two parsers beyond the four named in §1.7

`vitest.ts` and `tsc.ts` were added. §1.5 already required routing test output
"into the matching parser (`pytest.ts` / vitest reporter output)" without naming
a file for the JS half, and `tsc --noEmit` in a pre-commit hook or CI is the
exact case §1.3 exists to catch — routing either to `generic` would find the
location and throw away the test name, the assertion diff and the error code.

### The Pseudoterminal fallback is not built (§1.3)

§1.3 asks for "a wrapped `Pseudoterminal` for shells without integration".
Shipped instead: detection, a single non-repeating warning, and
`Omni: Capture Last Failure`, which falls back through the last completed
terminal command → the editor or terminal selection → the clipboard.

A pty wrapper would have to re-implement the shell prompt integration VS Code
already does, and it only ever produces a *worse* signal than the API — no exit
code, and a rendered grid instead of a stream. The degradation is documented and
the manual path works; if the soak in §5.7 shows shells without integration are
common in practice, that is the moment to reconsider, with evidence.

---

## What Phase 1 does not do

No Anthropic API call, no memory file, no code modification, and no
interpretation of screenshots — the browser bridge captures them as evidence and
nothing reads them. Those are Phases 2 through 4. The value here is that you can
break a fixture and, within a second, see a correctly classified, correctly
located, secret-free incident with **no API key configured at all**.
