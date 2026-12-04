# Phase 81 Summary — Coordinated checkpoints (R5) (2026-12-04)

Tracker: Linear SPE-43702 (n2.5 step); Notion graph-level task
42cbc1a0c7ae8105951bd91d1b2dffdb.

## Done (hermetic)

- **U1 Pair store** `src/session/pairs.ts` (new): `recordPair`
  (SAFE_ID-validated append to `checkpoints/<sessionId>/pairs.jsonl`
  + audit line with ids only), `readPairs`, `lookupPairs` (answers
  by graph id, substrate id or realm id, with ages). Malformed lines
  read as SCHEMA_INVALID. Single source of truth (D81-1): the session
  record is never duplicated.
- **U2 Snapshot seam**: `SnapshotRequest.pair` (substrate id +
  optional graph/tenancy) is recorded on the commit path only, after
  the manifest lands — a quota-gate refusal precedes the commit, so
  a gate-failed snapshot never pairs (D81-4).
- **U3 CLI**: `realm checkpoint pairs --graph <id>` prints the pair
  set with ages as JSON (no daemon needed); `record-pair`
  (`--session/--realm/--substrate [--graph]`) records order
  realm-first and prints the record. Usage line updated.
- **U4 Tests**: pair in both orders round-trips; the lookup returns
  the complete set for a graph with three checkpoints; a quota-gate
  refused snapshot leaves no pair; malformed ids/queries are
  SCHEMA_INVALID.

## Verification evidence (command, exit, 2026-12-04)

- `npm run typecheck` 0; `npm run build` 0; `npm run lint` no issues.
- `npm test`: 6471 tests / 6350 pass / **0 fail** / 121 skipped.
- `npm run test:scripts` 0; `npm run check:gates` 0 (one allowlisted
  R5 seam); `npm run check:docs` 0; `npm run test:coverage` ok;
  `npm run check:pack` 0; `npm run check:mcp` 0.
- CLI smoke: record-pair prints the record; pairs prints the set
  with `ageMs`; bad id → usage exit 2.

## Not done (next action)

- "One real graph-bound session with a checkpoint pair on record"
  needs the host side (Substrate) checkpointing a real session
  through this seam; hermetic 3/3 is claimed, live half carried.
  Orphaned snapshots become R7's reaping input (inventory minus
  paired realm ids — computable, not yet a surface).
