# Phase 82 Summary — Containment: proof or a narrower claim (R6) (2026-12-04)

Tracker: Linear SPE-43703 (n2.6 step); Notion graph-level task
42cbc1a0c7ae8105951bd91d1b2dffdb.

## Done (hermetic)

- **U1/U2 suite extended** (`test/integration/containment-escape.test.ts`,
  the existing Phase 1.2 suite, extended not duplicated): new vectors
  `f-egress` (exec to a non-allowlist host; stub-runner records
  transport-absence honestly, INACTIVE refuses by policy),
  `g-resource` (snapshot quota gate refuses a zero-cap create before
  any write — POLICY_DENIED, zero checkpoint dirs left) and
  `h-desktop` (no desktop fixture exists in that world, so the row
  records absence rather than pretending coverage). All gated the
  same way (`PODMAN_UNSUPPORTED_VERSION` here; 19 tests skip).
- **U3 claim narrowed**: `docs/integration/containment.md` carries
  the threat-model table, the regression registry (d-spike is the
  recorded entry; m1/m2 are the suite's self-checks), and how to run
  the suite from the docs alone. The README's containment paragraph
  is replaced by the suite-cited narrowed claim; the Omp guard doc is
  re-anchored to the suite + d-spike regression.
- **U4 lane**: `.github/workflows/containment.yml` — weekly cron
  (Monday 05:17 UTC) + workflow_dispatch, runs ONLY the escape suite
  file in the live lane.

## Verification evidence (command, exit, 2026-12-04)

- `npm run typecheck` 0; `npm run build` 0; `npm run lint` no issues.
- `npm test`: 6474 tests / 6350 pass / **0 fail** / 124 skipped.
- `npm run test:scripts` 0; `npm run check:gates` 0; `npm run check:docs` 0;
  `npm run test:coverage` ok; `npm run check:pack` 0; `npm run check:mcp` 0.

## Not done (next action)

- The live verdict: every exec/egress/desktop row that is proven
  `blocked-by-transport-absence` here needs a Podman 5.x host with
  the OpenShell stack. The suite + lane are wired; the Podman-5.x
  receipts are the live half. Desktop-channel coverage is a stub
  row (named gap).
