# Seeded-bug fixtures

Two deliberately broken applications, sixteen seeded bugs, and the ground truth
for every one of them. **Do not fix these bugs.** They are the benchmark corpus
for Phases 3, 4 and 7 (`PHASE-1-SENSING.md` §4: "this file is the ground truth
for Phases 3 and 4").

```
vite-react-broken/      Vite + React + TypeScript, 8 bugs, reproduced with vitest
fastapi-broken/         FastAPI + Pydantic, 8 bugs, reproduced with pytest
  bugs/<id>.json        ground truth — hand-written when the bug was seeded
  recorded/<id>.txt     verbatim output — generated, never edited
```

## Running them

```bash
npm run record:fixtures            # re-record all sixteen
node scripts/record-fixtures.mjs --check    # has anything drifted?
node scripts/record-fixtures.mjs react-03   # just one
```

First-time setup:

```bash
npm --prefix fixtures/vite-react-broken install
python -m venv fixtures/fastapi-broken/.venv
fixtures/fastapi-broken/.venv/Scripts/python -m pip install fastapi httpx pytest
```

## Ground truth

| field | meaning |
|---|---|
| `rootCause.file` | the file a human would open to fix it |
| `locatable` | whether a stack trace can reach `rootCause.file` at all |
| `expectedPrimaryFile` | where a documented miss lands instead |
| `expectedKind` / `language` | what `Incident.kind` and `.language` must be |
| `repro.command` | how the bug is reproduced |
| `notes` | why a miss is expected, when one is |

## The three expected misses

Phase 1's gate asks for ≥12 of 16 located, and the corpus lands 13. The three
misses are deliberate, and the corpus would be less useful without them — a
benchmark where every case is winnable measures nothing at the boundary.

- **`react-06-css-class-typo`** — a CSS module class name typo. Nothing throws;
  the layout is just wrong. There is no stack trace in existence for this bug,
  so the incident lands in the test file. This is the honest ceiling of what
  sensing can do, and the case Phase 3 has to earn its keep on.

- **`fastapi-04-n-plus-one-query`** and **`fastapi-07-missing-db-index`** — both
  raise from inside `app/db.py`, so the deepest project-owned frame is the data
  layer rather than the caller that issued the bad query pattern. In a real
  service the same error would surface from `site-packages` and the first
  project-owned frame *would* be the caller; here the fake database is project
  code, so the stack legitimately points at it.

Each is asserted at its actual landing site rather than skipped, so the day one
of them starts behaving differently, the test says so.

## Why the reproductions look the way they do

Several bugs needed a specific reproduction to be observable at all, and the
choices are worth knowing before changing them:

- **`react-07-infinite-effect-loop`** installs a `window` error listener and
  re-throws. React reports an error thrown inside a passive effect to the
  window, not to the caller, so without it every test passes while the component
  loops forever. Re-throwing preserves the original stack, which is what makes
  the incident point at the hook.

- **The FastAPI fake database enforces a query budget and a statement timeout.**
  An N+1 query and a missing index are performance bugs and raise nothing on
  their own. The instrumentation is the same thing a real service gets from a
  connection-pool limit and a statement timeout — the budget is exceeded because
  the code really does issue N+1 queries.

- **Recordings are made without `CI=1`.** vitest suppresses its unhandled-error
  report under CI, and that report was the only signal one bug produced.
