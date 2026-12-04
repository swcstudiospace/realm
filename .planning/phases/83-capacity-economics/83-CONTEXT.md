# Phase 83 CONTEXT — Capacity economics for the desktop era (R7) (2026-12-04)

Program: v12.0 The sandbox joins the loop (Phase 83 of 77-84).
Requirements source: uplift R7 spec (n2.7 step SPE-43706
`Separate v11-independent record-only slices` + n4.5 proof design
`Define R7 as a repeatable drill`) + ROADMAP Phase 83. Tracker:
Linear SPE-43706; Notion graph-level task
42cbc1a0c7ae8105951bd91d1b2dffdb.

## Ground truth on this host

- Podman 4.9.3: the real image cannot run; image-measured machine
  cost is the live half by definition, not by omission.
- Volumes/snapshots orphans: the machine FSM has orphaned-reaped
  semantics; orphan-cleanup owner/trigger/bound is n5 OPEN-5
  (injected until the pick lands) — R7 fixes a bound policy, not
  the mechanism question.
- The quotas system (inventory, quota fit, snapshot gate) owns
  eviction holds (never under an active sandbox, never the only
  or newest checkpoint, never a partial).

## Locked decisions

- **D83-1 per-machine cost labels its provenance**: image-measured
  cost is labelled live-carried; the hermetic number is measured
  from committed checkpoints/sessions on this host and states its
  source field so the record can never fake provenance.
- **D83-2 capacity = min over bounded resources**: the sustainable
  count is the minimum of per-resource headrooms; the record names
  the binding resource + computed headroom (explain-the-number).
- **D83-3 reaping closes the loop under quotas**: grace-windowed,
  audit-recorded, holds inherited from the gate's eviction policy.
- **D83-4 admission refuses with the capacity payload**: the
  structured refusal (Phase 79 shape) carries the capacity state;
  the checker is a pure function of the record.

## Evidence pointers

- Inventory + holds: `src/quotas/inventory.ts`,
  `src/quotas/snapshot-gate.ts` (`selectEvictionCandidates`).
- Quota fit: `src/quotas/quotas.ts` (`checkQuotaFit`,
  `QuotaRefusalError` with the refusal envelope).
- Machine states: `src/machine/states.ts`,
  `src/machine/lifecycle.ts` (reap() → orphaned-reaped only).
- Status surface: `docs/` JSON records (pattern from Phase 78's
  register).
