# Phase 84 CONTEXT — The verification template, exported as a kit (R8) (2026-12-04)

Program: v12.0 The sandbox joins the loop (Phase 84 of 77-84).
Requirements source: uplift R8 spec (n2 section R8 + n4.6 proof
design `Package R8 as a versioned copy-or-submodule kit of floors
checker, mutation workflow, drill harness and receipt pattern`)
+ ROADMAP Phase 84. Tracker: Linear SPE-43706-scope (n2 step;
phases 77-84's own R8 phase); Notion graph-level task
42cbc1a0c7ae8105951bd91d1b2dffdb.

## Locked decisions

- **D84-1 copy, not submodule**: the kit is consumed by copy. Its
  own directory (`kit/verification/`) + version; vendor-neutral
  (no Realm import paths inside the kit).
- **D84-2 adoption is a checkable state**: `conformance.mjs`
  exits green only when (a) floors exist AND are enforced (never
  reportOnly), (b) a mutation lane exists, (c) receipts are being
  produced (schema-matching files present). A README claim alone
  never passes.
- **D84-3 dogfood by equality**: the kit's floors copy MUST equal
  this repo's live `scripts/check/coverage-floors.json`; the
  conformance check asserts it, so the kit cannot silently rot.
- **D84-4 version bump is procedural**: adoption record version <
  kit version → conformance fails. The bump where it fails once
  (kit version moved, record stale) is the exercised procedure.
- **D84-5 the guide is a playbook**: `README.md` in the kit,
  addressed to an adopting agent, imperative steps, no human essay.

## Evidence pointers

- Floors source: `scripts/check/coverage-floors.json` +
  `scripts/check/coverage.mjs` (the checker) + this repo's floors
  are enforced (`reportOnly: false`).
- Mutation lane: `.github/workflows/mutation.yml` (weekly cron;
  non-blocking; survivors reported, never a failure).
- Receipt pattern: the Phase 71 attach receipt
  (`docs/verification-evidence/phase-70-76-evidence-template.md`)
  generalised (environment, image digest, timings, verdict) +
  R2's live-debt register receipts.
- Fixture repos live under `test/support/` (never shipped).
