# Phase 81 CONTEXT — Coordinated checkpoints (R5) (2026-12-04)

Program: v12.0 The sandbox joins the loop (Phase 81 of 77-84).
Requirements source: uplift R5 spec (n2.5 decompose step SPE-43702
`Split R5 into pair-record write path, snapshot-gate guard, then
joint lookup` + n3.6 pair-record design) + ROADMAP Phase 81.
Tracker: Linear SPE-43702 (node n2); Notion graph-level task
42cbc1a0c7ae8105951bd91d1b2dffdb.

## Locked decisions

- **D81-1 single source of truth**: `pairs.jsonl` per session
  checkpoint directory (`checkpoints/<sessionId>/`), NOT duplicated
  into the session record (which stays byte-identical). The session
  dir is the record's physical home; the lookup enumerates it.
- **D81-2 both orders, one writer**: order substrate-first rides
  `SnapshotRequest.pair` and is written from the commit path;
  order realm-first is written imperatively via an exported
  `recordPair`. Lookup is order-agnostic.
- **D81-3 ids validated on write, read defensively**: pair ids are
  SAFE_ID on write; malformed lines read as SCHEMA_INVALID.
- **D81-4 gate by ordering**: the pair is written only after the
  snapshot's manifest lands; a quota-gate refusal precedes the
  commit, so a gate-failed snapshot never pairs.
- **D81-5 pair carries graph + tenancy**: `graphId`/`tenancy` ride
  the pair when the host supplies them (either order); orphaned
  snapshots are computable as inventory minus paired realm ids
  (R7's input).

## Evidence pointers

- Snapshot seam: `src/session/checkpoint.ts` (`SnapshotRequest`,
  `snapshotLocked` commit + manifest write at line ~251, gate at
  line ~232).
- CLI: `src/cli/checkpoint.ts` (verbs create/restore, flags
  --workspace/--id each once).
- Layout: `src/session/paths.ts` (`checkpointSessionDirOf`,
  `isSessionId` safe set; audit via `src/audit/log.ts`).
- Quota gate (integration by ordering):
  `src/quotas/snapshot-gate.ts`.
