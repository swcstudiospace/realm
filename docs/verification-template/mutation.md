# Mutation workflow

The mutation gate proves the tests can catch real bugs, not just cover lines.
Stryker is not installed (research recorded a 188-package tree and an
unproven fit with `node:test` on compiled output), so the repository ships its
own fallback: `scripts/mutation/run.mjs` mutates TypeScript sources one at a
time — relational operator swaps, boolean flips and similar single-token
changes — compiles with the repo `tsc`, and runs the tests covering that
file. A mutant the suite still passes is a **survivor**: a report row, never
a process failure.

## Running it

```
node scripts/mutation/run.mjs [--root <dir>] [--report <file>] [--cap <n>] [--timeout-ms <ms>]
```

- `--cap` bounds the mutant count (`MAX_MUTANTS`, default 12) so a run stays
  within budget; `--timeout-ms` (default 180000) bounds each test spawn.
- The campaign writes its survivor report to the `--report` path.
- It is scheduled, not per-PR: `.github/workflows/mutation.yml` runs Mondays
  06:00 UTC plus `workflow_dispatch`, with a 45-minute job timeout. Survivors
  are reported; the workflow never fails on them.

The decision this encodes (owner decision D6, 2026-10-29): the scheduled
mutation workflow is in the signed-off set, and survivors are signal, not
verdicts.

## Workflow for a survivor

1. Read the survivor row: file, line, operator swapped, tests that ran.
2. Decide: missing test (add one) or equivalent mutant (the swap changes
   nothing observable — record that reasoning next to the row).
3. Add the killing test, re-run the campaign for that file, confirm the row
   is gone.

## Worked failure example: mutation survivor

A campaign over a bounds check reports one survivor row (illustrative shape):

```
survivor  src/host/allowlist.ts:118  relational  `<` -> `>=`  tests: allowlist.test.js (3 passed)
```

Reading the source shows the comparison guards an empty-range early return
that no test exercises: every existing test passes a non-empty range, so the
flipped operator never changes an outcome. The template fix is a boundary
test — an empty range and a single-element range — committed with the
campaign report. Re-running the campaign for that file produces zero rows.
If instead the operator truly could not change behaviour (e.g. the branch is
defensive against an impossible input), the fix is a comment at the guarded
line saying so, and the survivor is accepted with reasoning, not with a
suppression flag.
