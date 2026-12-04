# Graph states dialect mapping: Realm states to fabric loop phases

Read date: 2026-12-04 (ISO 8601). Locked by `.planning/phases/77-graph-dialect-published/77-CONTEXT.md` ("Mapping table"); the code table is `src/session/graph-mapping.ts` and the two must agree row for row.

## Purpose

This document publishes the dialect mapping that lets a future reader (and the Subavigation S2 join) project Realm's graph states onto the fabric loop phases — discuss, plan, execute, verify, ship — without Realm calling, or depending on, the fabric. Per D77-5 the mapping is a document plus a fixture-tested table in code, not a runtime dependency.

## Realm has no Substrate client

Realm gains no outbound clients (D77-1, seam-only, kept). The graph binding is recorded data supplied by the host at attach; Realm reads it, validates the shape, records, stamps, and publishes it. It never calls a Substrate, Swarm, or ledger endpoint. `realm-only` below means a Realm consistency verdict with no fabric counterpart; it is not a phase the fabric executes.

## Mapping tables

### GraphState to loop phase

| GraphState | Loop phase | Rationale |
|---|---|---|
| queued | plan | Work is accepted and waiting its turn; the fabric's planning stage owns it next. |
| running | execute | Work is actively in progress. |
| waiting | discuss | Awaiting an operator or host decision (the question layer), not execution. |
| reconciling | realm-only | Realm's own consistency verdict; no fabric counterpart. |
| conflicted | realm-only | Realm's own consistency verdict; no fabric counterpart. |
| paused | discuss | Suspended pending an operator or host decision (the question layer), not execution. |
| failed | verify | The failure is presented for verification before any retry through queued. |
| completed | ship | Work is done and ready to ship. |

### RootState to loop phase

| RootState | Loop phase | Rationale |
|---|---|---|
| idle | plan | No work is in progress; the root is ready for planning. |
| progressing | execute | The root's work is actively in progress. |
| conflicted | realm-only | Realm's own consistency verdict; no fabric counterpart. |
| degraded | verify | The root is degraded; the degradation is presented for verification. |
| reconciled | ship | The root is reconciled and ready to ship. |

## Unverified open question

Semantic ownership is asserted by the host, shape only validated. A host asserting another graph's id (or a state the host does not own) is not checkable by Realm: the binding is a host assertion, recorded and auditable, and shape validation (`SCHEMA_INVALID` on a malformed binding, D77-3) is the only gate Realm can enforce. Whether the asserted id is the host's to assert remains an unverified open question; no historical receipt or transcript is acceptance evidence for it.
