<!-- openwiki:v1 {"module":"src/knowledge","sourcesHash":"c6f7f922f8322712b54f0fc60e5d278e64760943c1960cac2ee3dcace4440987","sourceSha":"f07cdafbecc3bda9d24bcb5f818d2cdfc0a2e8c3","sources":["src/knowledge/compensation.ts","src/knowledge/confinement-rollout.ts","src/knowledge/dataplane-client.ts","src/knowledge/dataplane-ports.ts","src/knowledge/dataplane-runtime.ts","src/knowledge/dataplane.ts","src/knowledge/exec-steering.ts","src/knowledge/local.ts","src/knowledge/service-supervisor.ts","src/knowledge/substrate.ts"]} -->
# src/knowledge

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements daemon-side knowledge reads and the substrate data-plane client, gates, and per-session runtime for writes, execs, services, egress, pushes, and credential leases.

## Interface

- `src/knowledge/compensation.ts` exports `EffectOutcome`, `Compensation`, and `createCompensation(client, registry, sessionId)`; `createDataplaneGate` in `src/knowledge/dataplane.ts` delegates `compensateEffects` and `resumeCompensations` to it.
- `src/knowledge/confinement-rollout.ts` exports `ConfinementRollout`, constructed by `createDataplaneRuntime` and used for `admit`, `admitCommand`, `admitPath`, `epochs`, `egress`, and `sandboxRecreated`.
- `src/knowledge/dataplane-client.ts` exports `StoredRecord`, `DataplaneReply`, `ListFilter`, `DataplaneClient`, `isRecord`, `recordOf`, and `createDataplaneClient`.
- `src/knowledge/dataplane-ports.ts` exports `SandboxResult`, `DataplanePorts`, `Confined`, `RuntimeState`, `StateFile`, and `openStateFile`.
- `src/knowledge/dataplane-runtime.ts` exports `DATAPLANE_TICK_MS`, `DataplaneRequest`, `DataplaneRuntime`, `DataplaneRuntimeOptions`, and `createDataplaneRuntime`, which constructs `ExecSteering`, `ConfinementRollout`, and `ServiceSupervisor`.
- `src/knowledge/dataplane.ts` exports `AdmittedWrite`, `ExternalEffect`, `PushDetail`, `JournalledPush`, `DataplaneGate`, `DataplaneGateOptions`, `releaseCrewClaims`, and `createDataplaneGate`.
- `src/knowledge/exec-steering.ts` exports `ExecOp`, `ExecView`, and `ExecSteering`.
- `src/knowledge/local.ts` exports `SkillListItem`, `SkillsListValue`, `KnowledgeReadValue`, `KnowledgeSearchHit`, `KnowledgeSearchValue`, `resolveSkillDirs`, `listSkills`, `readSkill`, `searchLessons`, `readLesson`, and `searchKb`.
- `src/knowledge/service-supervisor.ts` exports `ServiceDeclaration`, `ServiceView`, and `ServiceSupervisor`.
- `src/knowledge/substrate.ts` exports `SubstrateConfig`, `resolveSubstrateConfig`, `searchSubstrateLessons`, `callSubstrateTool`, and `toolPayload`. No external callers outside this module are shown in the provided source.

## Contracts

- `recordOf` throws `POLICY_DENIED` via `makeRealmError` when `reply.ok` is false or `reply.record` is undefined. `createDataplaneClient.call` throws `REALM_NOT_ACTIVE`/`MCP_INPUT_FAILED` for non-record or non-boolean-`ok` replies; `list` throws `POLICY_DENIED` when `!reply.ok`.
- `createCompensation` deduplicates per `record.key` through `running`; `compensate` iterates the `plan` result in order, breaks on `compensator === null` or a failed undo, and returns outcomes built with `Number(record.data["callSeq"])` and `String(record.data["effect"])`. `attempt` returns `false` without calling the compensator when `token`, `callSeq`, or `effect` have wrong types, calls `fail` with `why` sliced to 500 chars on compensator error, and calls `confirm` on success. `resume` lists `undoing` records with key prefix `` `${sessionId}:` ``.
- `ConfinementRollout.admit` throws `POLICY_DENIED` when `#holding` is true, `blockedEpoch !== null`, or a non-empty `applied.commands` list excludes both the full command and its basename. `admitPath` throws `POLICY_DENIED` when non-empty `writePaths` match no prefix. `epochs` throws `REALM_NOT_ACTIVE`/`MCP_INPUT_FAILED` for a failed or non-array reply, skips records with non-number `epoch`, non-string `policyDigest`, or `inFlight > 0`, and `#apply` returns early when `ports.state() !== "active"`.
- `DataplaneRuntime.tick` coalesces concurrent rounds via `ticking ??=`; `round` catches per-step errors and forwards them to `onError`. `close` is idempotent through `closed`, clears the interval, awaits `ticking`, and reports remaining transitions.
- `ExecSteering.directive` throws `REALM_NOT_ACTIVE` for unknown `execId` or non-active state and `POLICY_DENIED` when `seq` is not a safe integer or `seq <​= exec.seq`. `#pause`, `#resume`, and `#stop` each throw `POLICY_DENIED` from disallowed states.
- `src/knowledge/local.ts` enforces `SAFE_NAME` (throws `SCHEMA_INVALID`), caps lists at 50, reads at 64 KiB, searches at 20 hits and 200-char excerpts, and caps `kb_search` at 2,000 opened files. Named reads distinguish absent (`ENOENT`/`ENOTDIR` → `undefined`/`"absent"`) from `PATH_ESCAPE` for symlinks and non-regular files; scan variants skip unpinnable entries.
- `resolveSubstrateConfig` returns `undefined` unless the URL parses, is `http:`/`https:`, has a loopback hostname, has no userinfo, a non-empty `REALM_SUBSTRATE_TOKEN`, and `REALM_SUBSTRATE_ALLOW_LOOPBACK_BEARER === "1"`. `callSubstrateTool` maps timeouts to `REALM_NOT_ACTIVE`/`TOOL_TIMEOUT` and caps bodies at 256 KiB.

## Connections

- `src/knowledge/dataplane-client.ts` depends on `callSubstrateTool` and `toolPayload` from `src/knowledge/substrate.ts` and `makeRealmError` from `../core/errors.js`; `src/knowledge/dataplane.ts` depends on both plus `createCompensation` and `CompensatorRegistry` from `../effects/compensators.js`.
- `src/knowledge/confinement-rollout.ts` depends on `validateEgressAllow`, `cutWorkload`, `RealmError`/`makeRealmError`, and types from `src/knowledge/dataplane-ports.ts`.
- `src/knowledge/dataplane-ports.ts` depends on `atomicWriteFile` and `observeSha256` from `../fs/atomic-write.js`.
- `src/knowledge/local.ts` depends on `node:fs`, `node:path`, `makeRealmError`, and `errnoOf`/`PROC_FD_DIR` from `../fs/canonicalize.js`.
- `src/knowledge/substrate.ts` depends on `makeRealmError`/`RealmError`, `packageVersion`, `withTimeout`, and the search types from `src/knowledge/local.ts`; it performs `fetch` POSTs to `config.url`.

## Review notes

- Check state-machine transitions and `recordOf`/`must` call sites, since several paths throw on substrate replies and ordering determines whether state is saved before or after side effects, notably `egress` saving `grants` last and `stop` in `src/knowledge/service-supervisor.ts` persisting `stopped` before signalling.
- Check any change to constants, caps, generation loops (`CLAIM_GENERATIONS`, `HELD_GENERATIONS`, `MAX_GENERATION`), and timeout values against all feature codes (`CF-REALM-01` through `CF-REALM-09` as used).
- Check that new filesystem paths in `src/knowledge/local.ts` still go through the pinned-descriptor helpers and `/proc/self/fd/<​fd>` traversal, and that new substrate calls preserve the error-code mapping and body caps.

<!-- openwiki:generated -->

## Files

- `src/knowledge/compensation.ts`
- `src/knowledge/confinement-rollout.ts`
- `src/knowledge/dataplane-client.ts`
- `src/knowledge/dataplane-ports.ts`
- `src/knowledge/dataplane-runtime.ts`
- `src/knowledge/dataplane.ts`
- `src/knowledge/exec-steering.ts`
- `src/knowledge/local.ts`
- `src/knowledge/service-supervisor.ts`
- `src/knowledge/substrate.ts`
