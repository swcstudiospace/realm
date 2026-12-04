# Phase 80 CONTEXT — Three FSMs, one conformance (R4) (2026-12-04)

Program: v12.0 The sandbox joins the loop (Phase 80 of 77-84).
Requirements source: uplift R4 spec (n2.4 decompose step SPE-43701
`Isolate R4 conformance table plus gate wiring` + n4.3 proof
design) + ROADMAP Phase 80. Tracker: Linear SPE-43701 (node n2);
Notion graph-level task `42cbc1a0c7ae8105951bd91d1b2dffdb`.


## Locked decisions

- **D80-1 the quadruple**: conformance is judged on
  (machine, session, graph, root) — root included because R4
  names graph/root in the table.
- **D80-2 forbidden-rule table as data**: named rules (e.g.
  `machine-ready-needs-active`), not a 7×5×8×5 enumeration.
  A triple the rules never forbid is allowed; a value outside the
  three families is forbidden (fail-closed).
- **D80-3 the gate cites**: the mutation gate takes an optional
  conformance context; a violation refuses with REALM_NOT_ACTIVE
  and names the rule + table version (`v1`). Callers that know
  no machine/graph state pass nothing (byte-identical).
- **D80-4 no controller edit**: `src/lifecycle/controller.ts`
  is at its module-size ceiling (1133, allowlisted); the table
  lives beside the gate without touching the controller. No live
  supplier of desktop machine/graph state exists in the session
  controller today — the dispatcher wiring it would need is
  deferred honestly (the gate consult is the seam).
- **D80-5 machine IS the desktop session state set**: the
  triple covers v11 display/input/viewer readiness via the
  machine dimension (`ready`); no fourth state set exists or is
  created (sequence note: v11 shapes consumed, not forked).

## Evidence pointers

- Machine FSM: `src/machine/states.ts` (7 states, 10 edges,
  `isTransitionAllowed(OFF/ORPHAN_SOURCES)`).
- Session FSM: `src/core/states.ts` (5 states, 9 edges,
  `ALLOWED_TRANSITIONS`).
- Graph FSM: `src/session/graph-states.ts` (8 GraphState values,
  `isLegalTransition`), RootState 5 values (no transition table).
- Seam: `src/lifecycle/mutation-gate.ts` (46 lines, `GateOutcome`
  refused carries only `{code}`; `MutationDenyCode` = REALM_UNBOUND
  | REALM_STOPPING | REALM_NOT_ACTIVE).
- Desktop: `src/desktop/` has tools + viewer/presence, no
  separate display state set — readiness lives on the machine.
