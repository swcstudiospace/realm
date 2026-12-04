`Tracker mapping (2026-12-04):` canonical uplift = graph ut-492f490674-ddf8af5c (Linear SPE-43684..43690, Notion task 42cbc1a0). Phase 77 implementation = graph sub-issue SPE-43735 (n7.3). Notion mirror: `[v12 Phase 77] The graph dialect, published (R1)` (42cbc1a0-c7ae-8105-a1f9-d16d60e63a0c), under epic `[v12] The sandbox joins the loop` (42cbc1a0-c7ae-8189-8848-f18996fd2e51). Duplicate trackers created mid-run (SPE-43736, SPE-43741..43748) were cancelled on receipt of the uplift spec.

# Phase 77 CONTEXT — The graph dialect, published (R1)

Program: v12.0 The sandbox joins the loop. Requirements source: the R1
uplift (prompt §3 R1), ingested after Ultrathink. Sequencing: v11.0
(phases 70-76) is audited hermetic-complete/live-carried; this phase
consumes its landed shapes, forks nothing.

## Locked decisions (from the R1 prompt; not renegotiable in plan/execute)

- **D77-1 seam-only, kept**: Realm gains NO outbound clients. The graph
  binding is recorded data supplied by the host at attach; Realm reads,
  validates the shape, records, stamps, publishes. It never calls a
  Substrate/Swarm/ledger endpoint.
- **D77-2 additive, never required**: unbound sessions behave exactly as
  today. Every new field is optional; no existing record becomes
  unwritable; v1 anchor records remain verifiable.
- **D77-3 fail-closed**: a binding that cannot be validated (wrong
  shape) is refused with `SCHEMA_INVALID` before any byte is written.
- **D77-4 content rules unchanged**: anchor records carry ids and roots
  only, never audit content.
- **D77-5 mapping as data**: the dialect mapping is a document plus a
  fixture-tested table in code, not a runtime dependency.

## Evidence (map results, 2026-12-04)

- `up` control shape: `parseControlSelection` (`src/daemon/channel.ts:173`)
  asserts exact keys `["workspaceRoot"]`. `daemon.ts:615` case "up" →
  `admitUp(realPath, sessionId, correlationId, waiter, startedAt)`; the
  controller seam is `LifecycleController.create(workspaceRoot)`
  (`controller.ts:147`) → `persist(...)` (`:1107`).
- `SessionRecord` (`validate.ts:102`, `session-record.schema.json`) is
  frozen `additionalProperties:false` with 6 fields; writes funnel
  through `controller.persist()` + `SessionStore.orderedFields`
  (`store.ts:110`).
- Audit input (`src/audit/log.ts:41` `AuditEntryInput`) accepts optional
  `host`/`kid` written only when present — the exact pattern a
  `graphId` stamp must follow.
- Anchor: `ANCHOR_RECORD_VERSION = 1` (`anchor.ts:22`); `parseAnchorRecord`
  (`:162`) rejects non-1; `verifyAnchorRecord` (`:148`) hashes only the
  first `lineCount` lines; publisher `src/cli/anchor.ts:103`.
- Graph loop phases (forensic §1): discuss / plan / execute / verify /
  ship. `GraphState` (8 values) + `RootState` (5 values) in
  `src/session/graph-states.ts`; event log `graph-events.ts`.

## Mapping table (locked; doc + code must agree)

| GraphState | Loop phase | RootState | Loop phase |
|---|---|---|---|
| queued | plan | idle | plan |
| running | execute | progressing | execute |
| waiting | discuss | conflicted | realm-only |
| reconciling | realm-only | degraded | verify |
| conflicted | realm-only | reconciled | ship |
| paused | discuss | | |
| failed | verify | | |
| completed | ship | | |

- `reconciling` and `conflicted` have NO fabric counterpart (Realm's
  own consistency verdicts); the doc names them as such.
- `paused` and `waiting` project onto `discuss` (the question layer:
  awaiting an operator/host decision), not onto execution.

## Open questions: none blocking
Semantic ownership (another host asserting another graph's id) is not
checkable by Realm: the binding is a host assertion, recorded and
auditable. Shape is the only gate Realm can enforce; the doc states
this honestly.
