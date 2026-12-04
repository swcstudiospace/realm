# Phase 77 Plan — The graph dialect, published (R1, 2026-12-04)

Goal (ROADMAP): hosts bind sessions to graphs at attach; anchor
records carry the graph id; the state-to-phase mapping is published
as data. Closes ROADMAP SC 1-3. Closes no LIVE items (Hermetic-first;
the devnet publish is a manual owner step recorded in SUMMARY).

Units (file-disjoint; skip all gates/formatters; edit only):

- **U1 (anchor v2)** `src/audit/anchor.ts`, `test/audit/anchor.test.ts`,
  `src/cli/anchor.ts`, `test/cli/anchor.test.ts` — `AnchorRecord`
  becomes a discriminated union (`version: 1 | 2`); v2 adds
  `graphId: string`; `buildAnchorRecord` accepts optional `graphId`
  (emits v2 when present, v1 otherwise); `parseAnchorRecord` accepts
  both; `verifyAnchorRecord`/memo paths unchanged. CLI publisher reads
  `graphId` from the session record when present (v1 when absent).
- **U2 (attach binding)** `src/daemon/channel.ts`,
  `src/daemon/daemon.ts`, `src/lifecycle/controller.ts`,
  `src/contract/session-record.schema.json`,
  `src/contract/validate.ts`, `src/session/store.ts`,
  `src/audit/log.ts` (+ `src/daemon/client.ts`) — `up` accepts
  optional `graphId` (SAFE_ID `/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/`,
  `SCHEMA_INVALID` before any write, exact-key sets extended);
  `create(workspaceRoot, opts?)` threads it to `persist()`; session
  record gains optional `graphId` (orderedFields inserts after
  `sessionId`); audit input gains optional `graphId` (host/kid
  pattern). Unbound behavior byte-identical.
- **U3 (mapping)** `src/session/graph-mapping.ts`,
  `test/session/graph-mapping.test.ts`,
  `docs/integration/graph-states-mapping.md` — pure total table
  `GRAPH_PHASE_TARGET: Record<GraphState, LoopPhase | "realm-only">`
  + `ROOT_PHASE_TARGET` per `77-CONTEXT.md`; test asserts exact key
  coverage of both state sets (a future unmapped state fails). Doc
  cites official sources with read dates and the honesty pattern
  (dated claims, historical ≠ acceptance).

Constraints: no new npm dependency; no suppression comments; coverage
floors untouched; `process.env` only at entry edges; failures use
`RealmError` catalogue codes.

Verification (orchestrator, after units land): `npm run typecheck`,
`npm run lint`, `npm test`, `npm run test:scripts`,
`npm run check:gates`, `npm run check:docs`, build, `npm run test:coverage`.
Acceptance mapping: ROADMAP SC1 bound-session-stamped graph events
end to end (fixture); SC2 v2 round-trip + v1 verifies; SC3 key
coverage test. Devnet publish needs the owner's live key/endpoint and
is recorded as not-done with its next action.
