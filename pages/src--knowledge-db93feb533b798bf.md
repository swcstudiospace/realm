<!-- openwiki:v1 {"module":"src/knowledge","sourcesHash":"020809a2de63f1807af02ab864fd6409f049d24652b40b04d7ae87a928b796b6","sourceSha":"73a621fadeff0ebe5400751212d5de90b78acb94","sources":["src/knowledge/compensation.ts","src/knowledge/confinement-rollout.ts","src/knowledge/dataplane-client.ts","src/knowledge/dataplane-ports.ts","src/knowledge/dataplane-runtime.ts","src/knowledge/dataplane.ts","src/knowledge/each-in-turn.ts","src/knowledge/exec-steering.ts","src/knowledge/local.ts","src/knowledge/receipts.ts","src/knowledge/service-supervisor.ts","src/knowledge/substrate.ts"]} -->
# src/knowledge

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module provides the daemon-side substrate bridge, data-plane gates and runtime, and host-local readers for skills, lessons and workspace markdown.

## Interface

`src/knowledge/dataplane.ts` exports `createDataplaneGate` (`admitWrite`, `journalPush`, `externalEffects`, `compensateEffects`, `resumeCompensations`, `leaseSecret`, `close`), `releaseCrewClaims`, and the `AdmittedWrite`, `ExternalEffect`, `PushDetail`, `JournalledPush`, `DataplaneGate` types. `compensateEffects`/`resumeCompensations` delegate to `createCompensation` from `src/knowledge/compensation.ts`; `externalEffects` and `createCompensation` both issue a `CF-REALM-09` `plan` query.

`src/knowledge/dataplane-runtime.ts` exports `createDataplaneRuntime`, `DATAPLANE_TICK_MS` (5000), `DataplaneRequest` and `DataplaneRuntime` (`exec`, `write`, `mutate`, `control`, `stateChanged`, `tick`, `start`, `close`). It constructs `ExecSteering` from `src/knowledge/exec-steering.ts`, `ConfinementRollout` from `src/knowledge/confinement-rollout.ts` and `ServiceSupervisor` from `src/knowledge/service-supervisor.ts`, passing an admit callback bound to `ConfinementRollout.admitCommand`.

`src/knowledge/dataplane-client.ts` exports `createDataplaneClient`, `isRecord`, `recordOf` and the `StoredRecord`, `DataplaneReply`, `ListFilter`, `DataplaneClient` types, used by the gate, compensation, confinement, exec-steering and service-supervisor code. `src/knowledge/dataplane-ports.ts` exports `openStateFile` plus `DataplanePorts`, `Confined`, `RuntimeState`, `StateFile`, consumed by the runtime, confinement and supervisor.

`src/knowledge/local.ts` exports `resolveSkillDirs`, `listSkills`, `readSkill`, `searchLessons`, `readLesson`, `searchKb` and result types. `src/knowledge/substrate.ts` exports `resolveSubstrateConfig`, `searchSubstrateLessons`, `callSubstrateTool`, `toolPayload` and `SubstrateConfig`; `callSubstrateTool` is also called by `src/knowledge/dataplane-client.ts` and `src/knowledge/receipts.ts`. `src/knowledge/receipts.ts` exports `createReceiptSink`, `observeCall`, `ToolCallCapture`, `ReceiptSink`, `DeliveringReceiptSink`. `src/knowledge/each-in-turn.ts` exports `eachInTurn`, called by compensation `resume`, exec `reconcile` and service `tick`. `src/knowledge/confinement-rollout.ts` also exports `pathWithin`, called by `src/knowledge/dataplane.ts`.

## Contracts

`recordOf` in `src/knowledge/dataplane-client.ts` throws `POLICY_DENIED` when a reply is not `ok` or has no record; `call` throws `REALM_NOT_ACTIVE`/`MCP_INPUT_FAILED` when the substrate result is not a record reply with boolean `ok`; `list` throws `POLICY_DENIED` on a non-ok reply and otherwise returns `records ?? []`.

`src/knowledge/local.ts` enforces `SAFE_NAME` (single basename component) and non-empty queries with `SCHEMA_INVALID` before building paths, caps list at 50, reads at 64 KiB, searches at 20 hits, 200-character excerpts, skill head at 4 KiB, description at 500 chars and a `kb_search` scan at 2000 files; named reads return `absent` on `ENOENT`/`ENOTDIR` and throw `PATH_ESCAPE` for a symlink pre-check, non-regular file or other open failure, while scan variants convert such failures to skipping the entry.

`src/knowledge/substrate.ts` `resolveSubstrateConfig` returns `undefined` for empty, unparsable, non-http(s), non-loopback or userinfo-carrying URLs and when the loopback-bearer opt-in is not exactly `"1"`; `callSubstrateTool` maps timeout to `REALM_NOT_ACTIVE`/`TOOL_TIMEOUT`, 401/403 and oversize or malformed bodies to `REALM_NOT_ACTIVE`, and caps response bodies at 256 KiB.

`src/knowledge/compensation.ts` deduplicates concurrent undo per record key via a `running` map, breaks `compensate` on a `null` compensator or a failed undo, truncates failure `why` to 500 chars, and returns `EffectOutcome[]` in plan order. `src/knowledge/confinement-rollout.ts` `admit`/`admitPath` throw `POLICY_DENIED` while holding, when `blockedEpoch` is set, or when a command or path is outside the applied lists; `epochs` skips application when `inFlight > 0` or types are wrong, and `egress` throws `REALM_NOT_ACTIVE`/`MCP_INPUT_FAILED` on a malformed reply.

`src/knowledge/exec-steering.ts` `directive` throws `REALM_NOT_ACTIVE` for an unknown exec or non-active state and `POLICY_DENIED` for a non-safe-integer or non-increasing `seq`; `src/knowledge/service-supervisor.ts` `stop` throws `POLICY_DENIED` when no unit matches and persists stopped keys before killing. `src/knowledge/dataplane-runtime.ts` coalesces concurrent `tick` calls onto one `ticking` promise, routes each round step's errors to `onError`, and after `close` reports state as `"closed"`. `src/knowledge/receipts.ts` bounds its queue at 256, counts drops, and `close` races delivery against a bound and reports the drop count. `src/knowledge/each-in-turn.ts` runs every item, then throws only the first failure.

## Connections

All files depend on `makeRealmError`/`RealmError` from `../core/errors.js` for failures. `src/knowledge/dataplane-client.ts`, `src/knowledge/receipts.ts` and `src/knowledge/dataplane.ts` reach substrate only through `callSubstrateTool`/`toolPayload` in `src/knowledge/substrate.ts`, which uses `fetch`, `withTimeout` and `packageVersion`. The runtime, confinement, exec-steering and supervisor depend on `DataplaneClient` and sandbox/script helpers from `../runtime/dataplane-scripts.js`, `../runtime/egress.js` and `../contract/validate.js`; `src/knowledge/dataplane-ports.ts` persists state via `atomicWriteFile`/`observeSha256` from `../fs/atomic-write.js`. `src/knowledge/local.ts` uses Node `fs` descriptor APIs and `PROC_FD_DIR`/`errnoOf` from `../fs/canonicalize.js`; `src/knowledge/compensation.ts` depends on `CompensatorRegistry` from `../effects/compensators.js`.

## Review notes

Check any change to `src/knowledge/local.ts` keeps the name validation, pinned descriptor opens and caps together, and that scan paths still skip rather than throw. Check `src/knowledge/substrate.ts` keeps the loopback, protocol, userinfo and opt-in gates before any token is sent, and that error paths surface only catalogue errors. Check sequence and state transitions in `src/knowledge/exec-steering.ts`, `src/knowledge/confinement-rollout.ts` and `src/knowledge/service-supervisor.ts` still reject stale or out-of-state operations and persist state before side effects where the code does so. Check `src/knowledge/compensation.ts` still stops at the first un-undoable effect and never runs the same key concurrently. Check `src/knowledge/receipts.ts` queue bound and drop accounting, and `src/knowledge/dataplane-runtime.ts` closed-state and tick coalescing, after any edit.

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
