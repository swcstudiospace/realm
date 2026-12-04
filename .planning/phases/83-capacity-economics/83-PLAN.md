# Phase 83 Plan — Capacity economics for the desktop era (R7, 2026-12-04)

Goal (ROADMAP): a planner can know whether a machine can exist
before asking. Closes ROADMAP SC 1-3 (hermetic halves; image-measured
numbers carried).

Units (file-disjoint; skip all gates/formatters; edit only):

- **U1 (capacity record)** `src/quotas/capacity.ts` (new): versioned
  `CapacityRecord` (per-machine cost + provenance, headrooms,
  sustainable count = min over bounded resources, binding resource
  named); `measureCapacity(stateDir, seams, machines)` measuring
  this host (os + inventory); the record is checked into
  `docs/integration/capacity.json` (versioned file).
- **U2 (orphan reaping)** `src/quotas/reaping.ts` (new):
  `reapOrphans` — inventory-minus-session orphans younger than the
  grace window survive, older ones reap under the gate's eviction
  holds, every decision audit-recorded (audit lines for both
  protected and reaped).
- **U3 (admission)** `checkAdmission` in `capacity.ts`: pure
  function of (record, live machines); exhaustion refuses with
  `QuotaRefusalError` carrying the capacity payload (code stays
  POLICY_DENIED); a planner reading is documented in
  `docs/integration/capacity.md`.
- **U4 (tests)** `test/quotas/capacity-reaping.test.ts`: drill
  produces the record (binding resource = min headroom, named);
  young orphans survive + old reap + audit shows both; exhaustion
  refuses with the payload.

Verification (orchestrator): typecheck, lint, `npm test`,
`test:scripts`, `check:gates`, `check:docs`, `test:coverage`.
Image-measured numbers = live half (labelled in the record).
