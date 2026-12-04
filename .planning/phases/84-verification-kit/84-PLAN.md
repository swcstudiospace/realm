# Phase 84 Plan — The verification template, exported as a kit (R8, 2026-12-04)

Goal (ROADMAP): the verification discipline is an adoptable kit
with a conformance check, and this repo runs on its own kit.
Closes ROADMAP SC 1-3 (hermetic halves; real adoption by another
stack repo is that repo's program — fixture-proven here).

Units (file-disjoint; skip all gates/formatters; edit only):

- **U1 (kit)** `kit/verification/`: `README.md` (agent playbook,
  KIT_VERSION), `conformance.mjs` (the check, D84-2),
  `floors.schema.json` (the floors schema) + `floors.json` (this
  repo's floors, copied verbatim), `mutation.yml` (copied lane),
  `receipts.schema.json` (hermetic/live receipt pattern:
  environment, image digest, timings, verdict, provenance),
  `drills.md` (pointer to this repo's drill harness).
- **U2 (dogfood)** this repo's adoption record
  (`docs/integration/kit-adoption.json` with kitVersion); the
  conformance check asserts the kit floors copy EQUALs
  `scripts/check/coverage-floors.json`.
- **U3 (tests)** `test/kit/conformance.test.ts` + fixture repos:
  passes on this repo (self), passes on a minimal adopting
  fixture repo, fails on a fixture with floors present-but-unenforced
  (reportOnly true), fails when a kit bump lands without re-adoption.

Verification (orchestrator): typecheck, lint, `npm test`,
`test:scripts`, `check:gates`, `check:docs`, `test:coverage`.
Real adoption by another stack repo is fixture-proven.
