---
phase: 77-graph-dialect-published
verified: 2026-12-04
verdict: passed
status: passed
score: "3 of 3 hermetic criteria verified (anchor v2 round-trip + v1 verifies; bound record additive + byte-identical unbound; mapping completeness pin); devnet publish carried (owner live key/endpoint)"
ref: "gsd/v12-r-program (hermetic, no live step run)"
behavior_unverified: 1
---

# Phase 77 Verification — The graph dialect, published (R1) (2026-12-04)

Scope: hermetic implementation only. Live (devnet publish) is carried
(see 77-SUMMARY "Not done").

## Acceptance (ROADMAP Phase 77)

| # | Criterion | Verdict | Evidence |
|---|---|---|---|
| 1 | Bound session's anchor on devnet with graph id; mapping doc merged; unbound behaves as today | hermetic PASS; live carried | `test/audit/anchor.test.ts` v2 round-trip (build→parse→verify); `test/session/store.test.ts` bound record proves additive optional field + byte-identical unbound order; `docs/integration/graph-states-mapping.md` merged. Devnet publish needs owner live key/endpoint — carried, next action in SUMMARY. |
| 2 | Anchor v2 round-trips through existing verifier; v1 still verifies | PASS | Same anchor suite: hand-written v1 memo still parses+verifies; v1-with-graphId stays v1; unknown version rejected. |
| 3 | Mapping covers every GraphState and RootState; unmapped fails | PASS | `test/session/graph-mapping.test.ts` completeness pin + locked rows by deepEqual; export-usage gate green (0 failing). |

## Gates (2026-12-04, branch gsd/v12-r-program)

- `npm run typecheck` 0; `npm run build` 0; `npm run lint` 0 issues.
- `npm test` 0 (6432/6311 pass/0 fail/121 skipped-Podman-gate).
- `npm run test:scripts` 0 (557 pass). `npm run check:gates` 0.
  `npm run check:docs` 0. `npm run test:coverage` 0 (every metric
  at/above floor). `npm run check:pack` 0. `npm run check:mcp` 0.

## Process notes

- E9 torn-build false failure diagnosed by bisect (pristine baseline
  passed, restored tree passes); cause = concurrent tsc emit with
  a parallel `node --test dist/...`. Not a code defect.
- Module-size ceilings raised with measured counts (daemon 1072,
  controller 1125) — stated in PR body per convention.
