# Phase 81 Plan — Coordinated checkpoints (R5, 2026-12-04)

Goal (ROADMAP): Substrate checkpoints and Realm snapshots are one
findable lookup. Closes ROADMAP SC 1-3 (hermetic halves; the
"one real graph-bound session" half needs a live-window session
from the host side).

Units (file-disjoint; skip all gates/formatters; edit only):

- **U1 (pairs store)** `src/session/pairs.ts` (new): `CheckpointPair`
  + `PairRecord`, `recordPair(stateDir, sessionId, pair)` (validate
  ids, append `pairs.jsonl` atomically), `readPairs`, `lookupPairs`
  (enumerate session checkpoint dirs; answers by graph id,
  substrate id or realm id with ages). Malformed lines → SCHEMA_INVALID.
- **U2 (snapshot seam)** `src/session/checkpoint.ts`: `SnapshotRequest`
  gains optional `pair: { substrateCheckpointId, graphId?, tenancy? }`;
  written only on the commit path (after the manifest lands), so a
  quota-gate refuse precedes and never pairs. Audit line on pair.
- **U3 (CLI)** `src/cli/checkpoint.ts`: `pairs` verb (`--graph <id>`,
  prints the pair set as JSON) + `record-pair` verb
  (`--session/--realm/--substrate [--graph]`) for order realm-first.
- **U4 (tests)** `test/session/pairs.test.ts` (+ snapshot seam
  integration): pair in both orders; gate-failed snapshot never
  pairs; lookup returns the complete pair set for a graph with three
  checkpoints.

Verification (orchestrator): typecheck, lint, `npm test`,
`test:scripts`, `check:gates`, `check:docs`, `test:coverage`
(floors unmoved). Real graph-bound live session = live-window half.
