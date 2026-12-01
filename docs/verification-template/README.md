# Verification template

This directory exports the stack's best gates as a reusable template: how to
measure them, in what order, and what a failure looks like. Each page documents
one gate that already exists in this repository — the template invents no new
gates, it only shows how to adopt the ones here.

## The four gates

| Page | Gate | Enforced by |
| --- | --- | --- |
| `coverage-floors.md` | Per-directory coverage floors, measure-first | `scripts/check/coverage.mjs`, `scripts/check/coverage-floors.json`, CI `Coverage floors` step |
| `breaking-change-guard.md` | Breaking-change marker guard | `scripts/check/breaking-change-guard.mjs`, `.github/workflows/breaking-change-guard.yml` |
| `mutation.md` | Mutation workflow, survivors reported | `scripts/mutation/run.mjs`, `.github/workflows/mutation.yml` |
| `rollback.md` | Rollback to a known-good release | `.github/workflows/rollback.yml`, `scripts/release/rollback.test.mjs` |

## Adoption order

1. Coverage floors first: they are the cheapest signal and they run on the
   gate leg only (Node `22.x`, matching `gateNode` in
   `scripts/check/coverage-floors.json`) via `npm run test:coverage`.
2. Breaking-change guard second: it is a static check over the PR range with
   no test run (`npm run check:breaking`).
3. Mutation third: it is scheduled weekly (Mondays 06:00 UTC) because a full
   campaign is slow; adopt it after the suite is green under floors.
4. Rollback last: it is manual (`workflow_dispatch`) and only meaningful once
   releases exist to roll back.

## Worked failure examples

Every gate page ends with a worked failure example: the command that fails,
the output shape to expect, and the fix that lands in the template. The
examples are illustrative outputs of real commands, not new assertions.

## Sibling adoption (deferred)

Phase 65 SC-1 also requires one sibling adoption confirming the template
applies to a real gate. That sign-off is explicitly out of scope for the code
halves: it belongs to Wave B (live runs), together with any template fixes the
sibling review demands.

### Wave B verdict (2026-11-29): BLOCKED, no adoption recorded

An adoption search found no sibling program that has applied this template to a
real gate as of 2026-11-29. Agent-substrate references the "Realm template
method" only as an open planning question (N5-AMBUGUITIES.md A9), not an
applied gate; its planned `docs/coverage-floors.md` does not exist.
Claude-ultrathink hits are unrelated, and no Phase 7 adoption notes for this
template exist. Per the honesty rule this is recorded as BLOCKED, not claimed:
Phase 65 SC-1 stays open until a real adoption lands and any fixes it demands
are merged here.
