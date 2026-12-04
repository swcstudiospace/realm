---
phase: 81-coordinated-checkpoints
verified: 2026-12-04
verdict: passed
status: passed
score: "3 of 3 hermetic criteria verified (pair recorded both orders; gate-failed snapshot never pairs; lookup returns complete set for a 3-checkpoint graph); live graph-bound session carried"
ref: "gsd/v12-r-program (hermetic, no live step run)"
behavior_unverified: 1
---

# Phase 81 Verification — Coordinated checkpoints (R5) (2026-12-04)

## Acceptance (ROADMAP Phase 81)

| # | Criterion | Verdict | Evidence |
|---|---|---|---|
| 1 | Real graph-bound session pair on record | hermetic half PASS; live carried | Pair through the snapshot seam + `realm checkpoint pairs` prints it (smoke 2026-12-04). Real host-side session = live half. |
| 2 | Both orders; gate-failed never pairs | PASS | `pairs.test.ts`: substrate-first (seam) + realm-first (imperative) round-trip; quota-refused snapshot leaves no pair. |
| 3 | Lookup complete for three checkpoints | PASS | Three pairs (mixed orders) under one graph id; lookup returns all three with ages. |

## Gates (2026-12-04)

- `npm run typecheck` 0; `npm run build` 0; `npm run lint` no issues.
- `npm test`: 6471/6350 pass/0 fail/121 skipped.
- `npm run test:scripts` 0; `npm run check:gates` 0;
  `npm run check:docs` 0; `npm run test:coverage` ok;
  `npm run check:pack` 0; `npm run check:mcp` 0.
