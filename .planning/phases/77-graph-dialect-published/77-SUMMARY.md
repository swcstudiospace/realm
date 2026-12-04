# Phase 77 Summary — The graph dialect, published (R1) (2026-12-04)

Tracker: Linear SPE-43735 (graph n7.3); Notion `[v12 Phase 77] The
graph dialect, published (R1)` (42cbc1a0-c7ae-8105-a1f9-d16d60e63a0c).

## Done (hermetic, in this tree)

- **1.1 Binding at attach** (Unit U2a + U2b + audit-stamp):
  `up` accepts optional `graphId`, validated against the repo
  SAFE_ID shape (`/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/`) at
  `parseControlSelection` before any write (`SCHEMA_INVALID` on bad
  shape). Recorded in the session record (additive optional field,
  byte-identical when absent, preserved across hydrate/start) and
  stamped on every audit line of a bound session via `CallScope`
  (dispatch + daemon graphIds map). Unbound sessions behave
  byte-identically (record shape, audit shape, wire shape).
- **1.2 Anchor record v2**: `AnchorRecord` is now a v1|v2
  discriminated union; v2 adds `graphId`. `buildAnchorRecord`
  emits v2 when a binding exists, v1 otherwise (byte-identical memo
  for v1). `parseAnchorRecord` accepts both; `verifyAnchorRecord`
  unchanged (graphId is never hashed). CLI publisher reads the
  binding from the session record. Content rules unchanged: ids and
  roots only.
- **1.3 Mapping**: `src/session/graph-mapping.ts` (pure frozen
  tables; `GRAPH_PHASE_TARGET` over all 8 GraphStates,
  `ROOT_PHASE_TARGET` over all 5 RootStates, `realm-only` for
  reconciling/conflicted/conflicted) + completeness fixture +
  `docs/integration/graph-states-mapping.md` (dated honesty
  pattern, seam-only statement, honest ownership note: shape is
  validated; semantic ownership is the host's assertion).
- Export-usage allowlist +3 entries (test-only seams);
  module-size ceilings raised daemon 1055→1072,
  controller 1117→1125 (stated counts, same PR).

## Verification evidence (command, exit, date 2026-12-04)

- `npm run typecheck` exit 0; `npm run build` exit 0;
  `npm run lint` — no issues.
- `npm test` exit 0: 6432 tests, 6311 pass, 0 fail, 121 skipped
  (Podman-gated skips, expected on Podman 4.9.3).
- `npm run test:scripts` exit 0: 557 pass, 0 fail.
- `npm run check:gates` exit 0: closure clean, module size ok,
  export-usage 0 failing / 287 seams / 0 stale, lockfile clean,
  timing suites pass.
- Targeted: anchor v2 round-trip + v1 verifies; bound-record
  serialization order; bound-session audit stamping (admission +
  result); malformed graphId rejected before any write
  (dispatch/daemon/channel levels); mapping completeness.

## Not done (with next action)

- **Devnet publish of a bound session's anchor** (ROADMAP SC1 live
  half): needs the owner's live key + endpoint + real bound session.
  Next action: run the bound-session + anchor CLI on the operator
  stack; record the memo signature in this SUMMARY. The CLI ships in
  this PR and emits v2 when the record is bound.
- Greptile review: skipped per owner standing policy (D-v11-6
  carry-over); CI green is the merge record. Recorded in PR body.
- Lesson: running `node --test dist/...` concurrently with
  `npm test` (which tsc-rebuilds dist/) produced a torn-build
  false failure (enforce-default E9 SCHEMA_INVALID); serial rerun
  green. Rule: never run tests while a build emits into dist/.
