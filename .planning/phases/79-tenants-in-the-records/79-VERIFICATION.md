---
phase: 79-tenants-in-the-records
verified: 2026-12-04
verdict: passed
status: passed
score: "3 of 3 hermetic criteria verified (5 kinds round-trip attach->audit->record; REALM_NOT_ACTIVE+siblings parse to typed shape; runaway capped, sibling unaffected); host-attached real sessions carried (consumer phases)"
ref: "gsd/v12-r-program (hermetic, no live step run)"
behavior_unverified: 1
---

# Phase 79 Verification — Tenants in the records (R3) (2026-12-04)

Scope: hermetic implementation only. Host-attached live sessions
depend on consumer phases in their own programs.

## Acceptance (ROADMAP Phase 79)

| # | Criterion | Verdict | Evidence |
|---|---|---|---|
| 1 | Lane-shaped + GSD-shaped sessions with tenancy in records | hermetic PASS; live carried | `tenancy.test.ts` 5 kinds round-trip parse→record→audit; unbound gains no key in any layer; suffix/substring assertion corrected to a key check (tmp prefix contained "tenancy"). Host fixtures where W3 hasn't landed — labelled. |
| 2 | Refusals parse to the typed shape | PASS | `refusal-shape.test.ts` parses REALM_NOT_ACTIVE/SHELL_NOT_ALLOWED/REALM_UNBOUND/cause-carrying refusals + v1 literals without reading the message; semantics identical suites green. |
| 3 | Runaway tenant capped, sibling unaffected | PASS | `tenancy-quota.test.ts`: oldest eviction caps the runaway; sibling with headroom admitted; exhaustion envelope carries scope/limit/used/advice; unscoped callers byte-identical. |

## Gates (2026-12-04)

- `npm run typecheck` 0; `npm run build` 0; `npm run lint` no issues.
- `npm test` — full suite (see SUMMARY for final numbers).
- `npm run test:scripts` 0; `npm run check:gates` 0 (export-usage
  0 failing, stale entries pruned per rule); `npm run check:docs` 0;
  `npm run test:coverage` floors held; `npm run check:pack` 0;
  `npm run check:mcp` 0.
