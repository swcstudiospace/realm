# Phase 82 Plan — Containment: proof or a narrower claim (R6, 2026-12-04)

Goal (ROADMAP): the containment claim equals the evidence. Closes
ROADMAP SC 1-3 (hermetic halves; the live verdict stays pending).

Units (file-disjoint; skip all gates/formatters; edit only):

- **U1 (fixtures)** `test/integration/escape-vectors.ts`: the five
  families as data (threat, escape shape, workload, expected
  policy refusal) + `validateVectorTable` + `escapeById` lookups.
  Regression registry list (empty of confirmed escapes today).
- **U2 (suite)** `test/integration/escape-suite.test.ts`: hermetic
  half runs the dispatcher/policy edge for every fixture (the
  escape shape is refused with the catalogue code); live half is
  PODMAN-gated (REALM_LIVE_PRODUCTION + Podman 5.x + stack
  prerequisites, skips with the reason named). The suite is the
  test.
- **U3 (narrowed claim)** `docs/integration/containment.md`:
  threat-model rows per vector (what is covered, what is not);
  README line 15's paragraph replaced by the suite verdict;
  `docs/hosts/snippets/omp.md` line 257 ("guard, not containment")
  cited and re-anchored.
- **U4 (lane)** `.github/workflows/containment.yml`: weekly +
  workflow_dispatch live-lane run of the suite file; receipts dir
  `docs/integration/containment-receipts/`.

Verification (orchestrator): typecheck, lint, `npm test`,
`test:scripts`, `check:gates`, `check:docs`, `test:coverage`.
Live verdict + scheduled runs = live halves (named).
