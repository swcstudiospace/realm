<!-- openwiki:v1 {"module":"src/knowledge","sourcesHash":"6edde9566d8829f514d14ec03c5be3f4063f46e9a1c148c125184ce3b81bde97","sourceSha":"59b9bd6d8ff248c81b5011e28e43e12ddb18480b","sources":["src/knowledge/compensation.ts","src/knowledge/confinement-rollout.ts","src/knowledge/dataplane-client.ts","src/knowledge/dataplane-ports.ts","src/knowledge/dataplane-runtime.ts","src/knowledge/dataplane.ts","src/knowledge/each-in-turn.ts","src/knowledge/exec-steering.ts","src/knowledge/local.ts","src/knowledge/receipts.ts","src/knowledge/service-supervisor.ts","src/knowledge/substrate.ts"]} -->
# src/knowledge

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides daemon-side host knowledge access and substrate-backed confinement, execution steering, supervised services, egress, and compensation for one session.

## Interface

`src/knowledge/local.ts` exports `resolveSkillDirs`, `listSkills`, `readSkill`, `searchLessons`, `readLesson`, and `searchKb`, with result types `SkillListItem`, `SkillsListValue`, `KnowledgeReadValue`, and `KnowledgeSearchValue`. `src/knowledge/substrate.ts` exports `SubstrateConfig`, `resolveSubstrateConfig`, `searchSubstrateLessons`, `callSubstrateTool`, and `toolPayload`. `src/knowledge/dataplane-client.ts` exports `StoredRecord`, `DataplaneReply`, `ListFilter`, `DataplaneClient`, `isRecord`, `recordOf`, and `createDataplaneClient`, used by `src/knowledge/dataplane.ts`, `src/knowledge/compensation.ts`, `src/knowledge/confinement-rollout.ts`, `src/knowledge/exec-steering.ts`, and `src/knowledge/service-supervisor.ts`. `src/knowledge/dataplane.ts` exports `DataplaneGate`, `AdmittedWrite`, `ExternalEffect`, `PushDetail`, `JournalledPush`, `releaseCrewClaims`, and `createDataplaneGate`; it calls `createCompensation` and `createDataplaneClient` internally. `src/knowledge/dataplane-runtime.ts` exports `DATAPLANE_TICK_MS`, `DataplaneRequest`, `DataplaneRuntime`, and `createDataplaneRuntime`, which constructs `ExecSteering`, `ConfinementRollout`, and `ServiceSupervisor` from `src/knowledge/exec-steering.ts`, `src/knowledge/confinement-rollout.ts`, and `src/knowledge/service-supervisor.ts`. `src/knowledge/dataplane-ports.ts` exports `DataplanePorts`, `Confined`, `RuntimeState`, `StateFile`, and `openStateFile`. `src/knowledge/compensation.ts` exports `EffectOutcome`, `Compensation`, and `createCompensation`. `src/knowledge/receipts.ts` exports `ToolCallCapture`, `ReceiptSink`, `DeliveringReceiptSink`, `createReceiptSink`, and `observeCall`. `src/knowledge/each-in-turn.ts` exports `eachInTurn`, called by `src/knowledge/compensation.ts`, `src/knowledge/exec-steering.ts`, and `src/knowledge/service-supervisor.ts`.

## Contracts

`src/knowledge/local.ts` validates names against a single-component pattern and empty queries with `SCHEMA_INVALID`; named reads return `{status:"absent"}` for `ENOENT`/`ENOTDIR`, while symlink, non-regular, or other pinned-open failures throw `PATH_ESCAPE`. Its list, read, and search results are capped at 50 entries, 64 KiB, and 20 hits with 200-character excerpts, and `searchKb` opens at most 2000 files. `src/knowledge/substrate.ts` resolves a config only for an http(s) loopback URL without userinfo, with a non-empty token and `REALM_SUBSTRATE_ALLOW_LOOPBACK_BEARER="1"`; `searchSubstrateLessons` throws `POLICY_DENIED` when unconfigured and `SCHEMA_INVALID` for an empty query, and `callSubstrateTool` bounds the exchange by timeout and maps failures to `RealmError` codes. `src/knowledge/dataplane-client.ts` throws `REALM_NOT_ACTIVE`/`MCP_INPUT_FAILED` for malformed replies and `POLICY_DENIED` from `recordOf` when a reply is not ok or lacks a record. `src/knowledge/compensation.ts` deduplicates concurrent undo by record key in a map, validates `token`, `callSeq`, and `effect` types, records `fail` with a 500-character truncated reason or `confirm` on success, and `compensate` stops at the first `compensator === null` or first outcome with `undone === false`. `src/knowledge/confinement-rollout.ts` throws `POLICY_DENIED` from `admit`, `admitCommand`, `admitRewrite`, and `admitPath` when holding, blocked, outside write paths, held for review, or outside the applied command list; `epochs` and `egress` throw `REALM_NOT_ACTIVE`/`MCP_INPUT_FAILED` for malformed substrate replies. `src/knowledge/exec-steering.ts` refuses directives for unknown execs, non-active sessions, non-increasing or unsafe `seq`, and invalid state transitions with `REALM_NOT_ACTIVE` or `POLICY_DENIED`. `src/knowledge/service-supervisor.ts` throws `POLICY_DENIED` when stopping an unknown service name and `REALM_NOT_ACTIVE` when sandbox workloads or probes fail. `src/knowledge/receipts.ts` never throws from `offer`; its queue is capped at 256, excess or undelivered receipts increment a drop counter reported on `close`. `src/knowledge/each-in-turn.ts` runs every item, then throws the first failure.

## Connections

The module depends on `makeRealmError` and `RealmError` from core error code, egress and workload helpers from contract and runtime code, atomic file and canonicalization helpers from filesystem code, correlation IDs, canonical JSON and timeout helpers, and Node `node:fs`, `node:path`, `node:crypto`, and `fetch`. `src/knowledge/dataplane-ports.ts` persists `RuntimeState` to `<​stateDir>/runtime/<​sessionId>.dataplane.json` via `atomicWriteFile` with a prior SHA-256 check. `src/knowledge/substrate.ts` talks to substrate by two JSON-RPC POSTs, `initialize` then `tools/call`, and parses JSON or SSE `data:` payloads. Dataplane features use feature strings `CF-REALM-01` through `CF-REALM-09` through `DataplaneClient` calls `create`, `act`, `get`, `list`, `query`, and `emit`.

## Review notes

Check that new reads in `src/knowledge/local.ts` still go through the pinned-descriptor path and keep absent-versus-refusal behavior distinct. Check that `src/knowledge/substrate.ts` never copies the token, endpoint, or response body into thrown errors, and that timeout, 401/403, oversize, and malformed-body paths still map to catalogue errors. Check ordering in `src/knowledge/dataplane.ts` and `src/knowledge/confinement-rollout.ts` where state is saved after sandbox or substrate actions, especially grants saved only after cuts in `egress`. Check `inFlight` counting and the single-flight `ticking` guard in `src/knowledge/dataplane-runtime.ts`, sequence monotonicity and `retry` handling in `src/knowledge/exec-steering.ts`, stop recording before kill in `src/knowledge/service-supervisor.ts`, and the per-key in-flight map cleanup in `src/knowledge/compensation.ts`.

<!-- openwiki:generated -->

## Files

- `src/knowledge/compensation.ts`
- `src/knowledge/confinement-rollout.ts`
- `src/knowledge/dataplane-client.ts`
- `src/knowledge/dataplane-ports.ts`
- `src/knowledge/dataplane-runtime.ts`
- `src/knowledge/dataplane.ts`
- `src/knowledge/each-in-turn.ts`
- `src/knowledge/exec-steering.ts`
- `src/knowledge/local.ts`
- `src/knowledge/receipts.ts`
- `src/knowledge/service-supervisor.ts`
- `src/knowledge/substrate.ts`
