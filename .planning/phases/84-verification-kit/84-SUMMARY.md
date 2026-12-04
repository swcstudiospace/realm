# Phase 84 Summary — The verification template, exported as a kit (R8) (2026-12-04)

Tracker: Linear SPE-43706-scope (phases 77-84's own R8 phase);
Notion graph-level task 42cbc1a0c7ae8105951bd91d1b2dffdb.

## Done (hermetic)

- **U1 The kit** (`kit/verification/`, KIT_VERSION 1.0.0): agent
  adoption playbook (`README.md`, copy-consumable, no Realm imports),
  floors schema (`floors.schema.json` — enforced, never reportOnly) +
  `floors.json` (this repo's floors copied verbatim), mutation lane
  (`mutation.yml` copied), receipt schema (`receipts.schema.json` —
  environment, digest, timings, verdict, provenance), drill pointer,
  and the conformance check (`conformance.mjs`).
- **U2 Dogfood**: adoption record
  (`docs/integration/kit-adoption.json`, kitVersion 1.0.0);
  `conformance --self` asserts the kit floors copy equals this
  repo's live `scripts/check/coverage-floors.json` — the kit cannot
  rot behind its origin.
- **U3 Tests** (`test/kit/conformance.test.ts`, 4/4): passes on this
  repo (self), passes on a minimal adopting fixture repo, fails on
  floors present-but-unenforced (`reportOnly: true`), fails on a kit
  bump without re-adoption (stale record → re-adopt procedure).
- Receipt seed: `docs/verification-evidence/receipts/
  seam-phases-hermetic.json` — a genuine run receipt from this
  session's proof batteries (6477/6353/0/124), so the receipts
  check in conformance passes on the real repo.

## Verification evidence (command, exit, 2026-12-04)

- `npm run typecheck` 0; `npm run build` 0; `npm run lint` no issues.
- `npm test`: 6481 tests / 6357 pass / **0 fail** / 124 skipped.
- `npm run test:scripts` 0; `npm run check:gates` 0 (export-usage 0
  failing, 297 allowlisted, 0 stale); `npm run check:docs` 0;
  `npm run test:coverage` ok; `npm run check:pack` 0;
  `npm run check:mcp` 0.
- `node kit/verification/conformance.mjs --repo . --self` → ok.

## Not done (next action)

- Real adoption by another stack repo (agent-substrate/swarm) is
  that repo's program; the fixture repo here proves the mechanics
  (copy → conform → record). Live/hospit runs are outside this
  checkout's hermetic scope.
