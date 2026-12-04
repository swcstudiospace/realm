---
phase: 78-live-proof-scheduled
verified: 2026-12-04
verdict: passed
status: passed
score: "3 of 3 hermetic criteria verified (register generates 71/72/73 with needs+age; drill emits p50/p95 matrix or NOT_MEASURED; receipt-only update machinery); live numbers carried (shared live window + desktop baseline)"
ref: "gsd/v12-r-program (hermetic, no live step run)"
behavior_unverified: 1
---

# Phase 78 Verification — Live proof, scheduled (R2) (2026-12-04)

Scope: hermetic machinery only. Live halves remain register debt.

## Acceptance (ROADMAP Phase 78)

| # | Criterion | Verdict | Evidence |
|---|---|---|---|
| 1 | Register exists with v11's real debt (71/72/73), needs and age | PASS | `node scripts/check/live-debt.mjs --now 2026-12-04` lists 3 entries with proof/needs/age 0/lane operator; `live-debt.test.mjs` 6 pass (corpus shape, malformed exit-2, proven-flip closure, tie-break, parse refusals). |
| 2 | Cold-attach SLO is a number with p50/p95 under it | machinery PASS; numbers carried | `attach-matrix.mjs` emits the 2×2 p50/p95 matrix from LatencyBaseline (fixture-complete → exit 0; missing cells NOT_MEASURED; `attach-matrix.test.mjs` 9 pass). Real numbers need the shared live window (operator next action in live-debt.md). |
| 3 | Register updates from receipt-shaped records only | PASS | Generator flips entries only on a `proven`/`receipt landed` line (closed-by-receipt), never deletes; deferred+proven tie-break documented. |

- `npm run typecheck` 0; `npm run build` 0; `npm run lint` no issues.
- `npm run test:scripts` 0 (566 pass, includes live-debt 6 + attach-matrix 9).
- `npm run check:gates` 0 (export-usage 0 failing/287 seams; timing suites pass).
- `npm run check:docs` 0 (host paths, agents sync, default-mode).
