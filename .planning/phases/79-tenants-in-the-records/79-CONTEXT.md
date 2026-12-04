# Phase 79 CONTEXT — Tenants in the records (R3) (2026-12-04)

Program: v12.0 The sandbox joins the loop (Phase 79 of 77-84).
Requirements source: uplift R3 spec (SPE-43704, n3.1 design) +
ROADMAP Phase 79. Tracker: graph sub-issue SPE-43704; Notion mirror
`[v12 Phase 79] Tenants in the records (R3)` (42cbc1a0-c7ae-81ab-b0b5-faf35ba243d9).

Sequencing: extends Phase 77's attach binding seam (same validated
attach extension — graphId already landed; tenancy adds a sibling
field, not a parallel seam, per n3.1). Coverage floors unmoved.

## Locked decisions

- **D79-1 kind set (from uplift n3 conclusion)**: `swarm-lane |
  gsd-phase | autonogrammer-machine | human | other` + work identity
  `{claimId + correlation} | {planPhase + planStep} | {machineId}`
  (exact field shapes FIXED by Phase 78-style in-tree discovery at
  plan time — n5 ambiguity acknowledged).
- **D79-2 seam-only**: tenancy is host-supplied at attach, validated,
  recorded (session record + audit start/stop), returned. No Realm
  calls to Swarm/GSD. Same rule as D77-1.
- **D79-3 structured refusal envelope** `{state, reason, retryable}`
  beside the human message for REALM_NOT_ACTIVE and siblings —
  semantics unchanged, legibility added (n6 pick). Parser fixture
  proves typed mapping without string-matching.
- **D79-4 quotas**: tenancy scoping keys over existing
  src/quotas inventory + snapshot-gate (`checkQuotaFit` gains a
  tenant dimension; unscoped callers keep current semantics).
  Unscoped semantics unchanged (uplift edge case, locked).

## Evidence pointers (MapR3)

- Attach seam: `LifecycleController.create(workspaceRoot, opts?)`
  + `attach(hostAttachmentId)` string-only; tenancy rides
  `create` opts (recorded for session lifetime, not in-memory
  attaches) — attaches are not persisted, so tenancy lives in the
  record, mirroring graphId (D77-2 precedent).
- RealmError closed catalogue (29 codes) — structured envelope
  needs a shape + version decision at plan time (new frozen code
  vs envelope-only fields on existing codes).
- `QuotaBreach{scope,limit,used,advice}` computed then DROPPED at
  the gate — surfacing it is part of 3.3's typed refusal.
