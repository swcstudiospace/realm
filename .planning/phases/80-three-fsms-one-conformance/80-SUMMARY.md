# Phase 80 Summary — Three FSMs, one conformance (R4) (2026-12-04)

Tracker: Linear SPE-43701 (n2.4 step); Notion graph-level task
42cbc1a0c7ae8105951bd91d1b2dffdb.

## Done (hermetic)

- **U1 The table**: `src/lifecycle/conformance.ts` (new) — versioned
  forbidden-rule table as data (`CONFORMANCE_RULES`, 10 named rules
  + fail-closed `unknown-dimension`), `findViolation` (rule name +
  table version) and `isCombinationAllowed` over the quadruple
  (machine, session, graph, root). Pure module importing the three
  FSM families only. Machine dimension IS the desktop session state
  set (U4/D80-5): display/input/viewer readiness is machine
  readiness; no fourth state set.
- **U2 Gate consult**: `gateMutation` accepts an optional
  conformance context; a violation refuses with REALM_NOT_ACTIVE
  and cites `rule` + `tableVersion`. Context-free calls are
  byte-identical to today (no controller edit — its module-size
  ceiling forbids growth; no live supplier of desktop
  machine/graph state exists in the session controller today).
- **U3 Walks + restart**: `test/lifecycle/conformance.property.test.ts`
  — fast-check walks over all three tables (500 runs) advancing each
  dimension only when the resulting triple stays allowed; the oracle
  re-states the prompt's invariants (ready-only-under-active,
  running-only-under-active) independently of the rule names; the
  orphaned-reaped walk (session dies mid-attach) is first-class;
  every rule has a witnessed triple citing exactly it; a persisted
  (state, table-version) triple re-derives its verdict; the mutation
  gate refuses a forced illegal combination citing the table.

## Verification evidence (command, exit, 2026-12-04)

- `npm run typecheck` 0; `npm run build` 0; `npm run lint` no issues.
- `npm test`: 6466 tests / 6345 pass / **0 fail** / 121 skipped.
- `npm run test:scripts` 0; `npm run check:gates` 0 (export-usage
  0 failing after three allowlisted R4 seams); `npm run check:docs` 0;
  `npm run test:coverage` ok; `npm run check:pack` 0; `npm run check:mcp` 0.

## Not done (next action)

- Dispatcher wiring that supplies a live machine/graph/root context
  needs the machine state at dispatch time; today no supplier exists
  in the session controller, so the gate consult is a callable seam
  proven at the gate (SC3), not a wired prod path. A future phase
  owning the machine lifecycle in the controller closes it.
- Live behavior (real desktops reaped under the table) is a
  live-window half; the hermetic 3/3 is claimed.
