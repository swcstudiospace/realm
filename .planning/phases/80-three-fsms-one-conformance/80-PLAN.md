# Phase 80 Plan — Three FSMs, one conformance (R4, 2026-12-04)

Goal (ROADMAP): the three FSMs conform to one versioned table;
a forced illegal combination is refused at the mutation gate with
the table cited. Closes ROADMAP SC 1-3 (hermetic halves; no
live step).

Units (file-disjoint; skip all gates/formatters; edit only):

- **U1 (table)** `src/lifecycle/conformance.ts` (new): versioned
  forbidden-rule table as data (rules: ready-not-active,
  orphaned/stopped/disabled-not-active, terminal-not-connecting,
  running-needs-active, conflicted-needs-session,
  root-vs-graph rules); `findViolation` (rule name + version),
  `isCombinationAllowed`. Pure module, imports the three FSM
  tables; no I/O. Machine dimension IS the desktop session state
  set (U4).
- **U2 (gate consult)** `src/lifecycle/mutation-gate.ts`: optional
  conformance context `{machine, graph, root}`; on violation
  returns refused with `rule` + table version cited (code stays
  REALM_NOT_ACTIVE — additive optional fields only).
- **U3 (walks + restart)** `test/lifecycle/conformance.property.test.ts`:
  fast-check walks over the three transition tables (orphaned-reaped
  as a first-class walk: session active→error while machine is
  reaped); every visited triple must be allowed OR the walk step
  is refused by `findViolation` — a forbidden triple never
  stands; each rule has a witnessed triple asserting the exact
  rule fires; restart fixture: persisted (triple, table-version)
  re-derived; unknown version refuses.
- **U4 (desktop note)** header comment + SUMMARY documenting the
  4.3 closure (machine = desktop state set; no new state set).

Verification (orchestrator): typecheck, lint, `npm test`,
`test:scripts`, `check:gates`, `check:docs`, `test:coverage`
(floors unmoved; TODO: next pass — no). Acceptance mapping per
CONTEXT.
