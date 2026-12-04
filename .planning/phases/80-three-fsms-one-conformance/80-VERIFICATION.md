---
phase: 80-three-fsms-one-conformance
verified: 2026-12-04
verdict: passed
status: passed
score: "3 of 3 hermetic criteria verified (table merged + suite green under unmoved floors; walks never stand a forbidden combination incl. orphaned-reaped; gate refuses a forced illegal combination citing the table); live behavior + dispatcher live-context wiring carried"
ref: "gsd/v12-r-program (hermetic, no live step run)"
behavior_unverified: 1
---

# Phase 80 Verification — Three FSMs, one conformance (R4) (2026-12-04)

Scope: hermetic implementation only. Live machine/session/graph
interplay and a live-context dispatcher supplier need future
phases that own the desktop machine lifecycle in the controller.

## Acceptance (ROADMAP Phase 80)

| # | Criterion | Verdict | Evidence |
|---|---|---|---|
| 1 | Table merged; suite under existing floors | PASS | `conformance.ts` v1 + `conformance.property.test.ts`; `check:gates` 0, `test:coverage` ok (floors unmoved). |
| 2 | Walks never stand a forbidden combination; orphaned-reaped first-class | PASS | 500-run fast-check gated walks; oracle invariants restated independently; orphaned-reaped walk (session dies mid-attach) explicit. |
| 3 | Forced illegal combination refused at the gate citing the table | PASS | `gateMutation(policy, "error", { machine: "ready", ... })` returns `rule: "machine-ready-needs-active", tableVersion: "1"`; context-free call byte-identical. |

## Gates (2026-12-04)

- `npm run typecheck` 0; `npm run build` 0; `npm run lint` no issues.
- `npm test`: 6466/6345 pass/0 fail/121 skipped.
- `npm run test:scripts` 0; `npm run check:gates` 0;
  `npm run check:docs` 0; `npm run test:coverage` ok;
  `npm run check:pack` 0; `npm run check:mcp` 0.
