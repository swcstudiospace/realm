<!-- openwiki:v1 {"module":"src/knowledge","sourcesHash":"8878b9cfc21d0091866fee3c905e7538f0e6c3fcb834a8515e3498deb48b585c","sourceSha":"5310ee6a7f0d5f165ba218a1ba00a077369042c7","sources":["src/knowledge/compensation.ts","src/knowledge/confinement-rollout.ts","src/knowledge/dataplane-client.ts","src/knowledge/dataplane-ports.ts","src/knowledge/dataplane-runtime.ts","src/knowledge/dataplane.ts","src/knowledge/each-in-turn.ts","src/knowledge/exec-steering.ts","src/knowledge/local.ts","src/knowledge/service-supervisor.ts","src/knowledge/substrate.ts"]} -->
# src/knowledge

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the daemon-side knowledge readers, substrate bridge, and substrate data-plane gates, runtime, and record-keeping for one session.

## Interface

- `src/knowledge/local.ts` exports `resolveSkillDirs`, `listSkills`, `readSkill`, `searchLessons`, `readLesson`, `searchKb`, and the `SkillListItem`, `SkillsListValue`, `KnowledgeReadValue`, `KnowledgeSearchHit`, `KnowledgeSearchValue` types; no caller is shown in the given sources.
- `src/knowledge/substrate.ts` exports `SubstrateConfig`, `resolveSubstrateConfig`, `searchSubstrateLessons`, `callSubstrateTool`, `toolPayload`; `src/knowledge/dataplane-client.ts` calls `callSubstrateTool`/`toolPayload`.
- `src/knowledge/dataplane-client.ts` exports `StoredRecord`, `DataplaneReply`, `ListFilter`, `DataplaneClient`, `isRecord`, `recordOf`, `createDataplaneClient`.
- `src/knowledge/dataplane.ts` exports `AdmittedWrite`, `ExternalEffect`, `PushDetail`, `JournalledPush`, `DataplaneGate`, `DataplaneGateOptions`, `releaseCrewClaims`, `createDataplaneGate`; it constructs `createDataplaneClient` and `createCompensation`, delegating `compensateEffects`/`resumeCompensations` to the latter.
- `src/knowledge/compensation.ts` exports `EffectOutcome`, `Compensation`, `createCompensation`.
- `src/knowledge/dataplane-ports.ts` exports `SandboxResult`, `DataplanePorts`, `Confined`, `RuntimeState`, `StateFile`, `openStateFile`.
- `src/knowledge/dataplane-runtime.ts` exports `DATAPLANE_TICK_MS`, `DataplaneRequest`, `DataplaneRuntime`, `DataplaneRuntimeOptions`, `createDataplaneRuntime`; it constructs `ExecSteering`, `ConfinementRollout`, and `ServiceSupervisor` (passing `confinement.admitCommand`), and exposes `exec`/`write`/`mutate`/`control`/`stateChanged`/`tick`/`start`/`close`.
- `src/knowledge/confinement-rollout.ts` exports `pathWithin` and `ConfinementRollout` (`sandboxRecreated`, `admit`, `admitCommand`, `admitRewrite`, `admitPath`, `epochs`, `egress`); `src/knowledge/dataplane.ts` also calls `pathWithin`.
- `src/knowledge/exec-steering.ts` exports `ExecOp`, `ExecView`, `ExecSteering`; `src/knowledge/service-supervisor.ts` exports `ServiceDeclaration`, `ServiceView`, `ServiceSupervisor`; both are driven by `createDataplaneRuntime` via `tick` and `control`.
- `src/knowledge/each-in-turn.ts` exports `eachInTurn`, called by `Compensation.resume`, `ExecSteering.reconcile`, and `ServiceSupervisor.tick`.

## Contracts

- `src/knowledge/dataplane-client.ts`: a reply that is not a record with boolean `ok` throws `REALM_NOT_ACTIVE`/`MCP_INPUT_FAILED`; `recordOf` throws `POLICY_DENIED` when `!ok` or `record` is absent; `list` throws `POLICY_DENIED` when `!ok` and otherwise returns `records ?? []`; `emit` throws `REALM_NOT_ACTIVE`/`MCP_INPUT_FAILED` on non-record or `isError` results.
- `src/knowledge/local.ts`: names not matching `SAFE_NAME` (or `.`/`..`) and empty queries throw `SCHEMA_INVALID` before path construction; strict pinned reads throw `PATH_ESCAPE` for symlinks and non-regular files and return `undefined`/`absent` for `ENOENT`/`ENOTDIR`, while scan variants skip unpinnable entries and absent directories yield empty results; caps are 50 list entries, 64 KiB reads, 20 hits, 200-character excerpts, 2,000 scanned KB files, with `.git`/`node_modules`, dot-directories and symlinks skipped in `searchKb`.
- `src/knowledge/substrate.ts`: `resolveSubstrateConfig` returns `undefined` for unset/unparsable/non-http(s)/non-loopback URLs, URLs with userinfo, missing token, or `REALM_SUBSTRATE_ALLOW_LOOPBACK_BEARER !== "1"`; `searchSubstrateLessons` throws `POLICY_DENIED` when unconfigured and `SCHEMA_INVALID` for blank query; exchanges time out at `timeoutMs ?? 5_000`, map 401/403 to `REALM_NOT_ACTIVE`/`POLICY_DENIED`, cap bodies at 256 KiB, and map other unusable replies to `REALM_NOT_ACTIVE`/`MCP_INPUT_FAILED`.
- `src/knowledge/compensation.ts`: per-key in-flight undos are deduplicated in `running`; malformed `token`/`callSeq`/`effect` or missing compensator records `fail` (reason truncated to 500 chars) and returns `false`; `compensate` iterates planned effects in order, breaking on a `null` compensator or first `!undone`, and `resume` processes `undoing` records prefixed `${sessionId}:` via `eachInTurn`.
- `src/knowledge/confinement-rollout.ts`: `admit` throws `POLICY_DENIED` while `#holding` or `blockedEpoch !== null`, and rejects commands outside a non-empty applied allowlist (full path or basename); `pathWithin` normalises prefixes (`posix.normalize`, trailing slashes and `.` stripped) before prefix comparison; `epochs` applies only when `inFlight === 0`, the sandbox is `active`, and epoch/digest types check out, setting `blockedEpoch` for narrowing failures and `#dirty` for rollback/recovery; `egress` saves `state.grants` only after rendering and cutting removed destinations.
- `src/knowledge/dataplane.ts`: `admitWrite` normalises the path, queries confinement, optionally claims crew paths (16 generations, `LOCK_CONFLICT` on waiting/decision, warning on `dataplane.unavailable`), and runs review only for paths within `reviewPaths`; review throws `POLICY_DENIED` unless a record for the exact before/after digests is `approved`; `leaseSecret` creates, issues (refusing on failed issue), and redeems a single-use lease; `close` swallows emit errors.
- `src/knowledge/exec-steering.ts`: directives throw `REALM_NOT_ACTIVE` for unknown execs or non-active state and `POLICY_DENIED` for non-safe-integer, non-increasing `seq`, or non-stop ops during kill-retry; workloads containing `=` in `workload[0]` or failing registration run unmarked.
- `src/knowledge/service-supervisor.ts`: `declare` retries `stopped`/`failed` records up to generation 1000; `stop` persists all unit keys in `state.stopped` before any emit/act/kill; `eachInTurn` runs every item and throws only the first failure after all complete.
- `src/knowledge/dataplane-ports.ts`: `openStateFile` rethrows non-`ENOENT` read errors, defaults missing fields, and `save` writes atomically with `expectedPriorSha256: observeSha256(path)` under a `0o700` directory.
- `src/knowledge/dataplane-runtime.ts`: `tick` coalesces concurrent rounds, `round` catches each step's error via `onError`, and after `close` no further ticks run and `state()` reports `"closed"`.

## Connections

- `src/knowledge/dataplane-client.ts` and `src/knowledge/substrate.ts` depend on `../core/errors.js`; `substrate.ts` also on `../core/package-version.js`, `../core/timeout.js`, `../session/paths.js`, and `local.ts` types.
- `src/knowledge/dataplane.ts` depends on `node:crypto`, `node:path`, `../observe/ids.js`, `../effects/compensators.js`, and sibling `compensation.ts`, `confinement-rollout.ts`, `dataplane-client.ts`, `substrate.ts`.
- `src/knowledge/confinement-rollout.ts` depends on `../contract/validate.js`, `../runtime/dataplane-scripts.js` (`cutWorkload`), `../runtime/egress.js` (`validateEgressAllow`), and `dataplane-client.ts`/`dataplane-ports.ts`.
- `src/knowledge/exec-steering.ts` and `src/knowledge/service-supervisor.ts` depend on `../runtime/dataplane-scripts.js` markers/workload builders and on `DataplanePorts`/`StateFile` from `dataplane-ports.ts`, which depends on `../fs/atomic-write.js` and `node:fs`/`node:path`.
- `src/knowledge/local.ts` depends only on `node:fs`, `node:path`, `../core/errors.js`, `../fs/canonicalize.js`, and `../session/paths.js` types.

## Review notes

- Check any change to caps, `SAFE_NAME`, pinned-open flags (`O_NOFOLLOW|O_NONBLOCK`, `lstat` pre-checks), or `/proc/self/fd` traversal in `src/knowledge/local.ts` against symlink-swap and non-regular-file cases, and that scan paths still skip rather than throw.
- Check error-code mapping in `src/knowledge/dataplane-client.ts` and `src/knowledge/substrate.ts` stays catalogue-only, that the token in `SubstrateConfig` reaches only the `authorization` header construction, and that loopback/userinfo/token/opt-in checks in `resolveSubstrateConfig` are not weakened.
- Check ordering invariants: save-last in `ConfinementRollout.egress`, stopped-before-kill in `ServiceSupervisor.stop`, seq monotonicity and `Math.max` adoption in `ExecSteering`, break-on-first-failure in `Compensation.compensate`, and per-key deduplication in `Compensation.undo`.
- Check `DataplaneRuntime.round` still isolates step failures, `close` still awaits the in-flight tick, and `openStateFile.save` still passes the observed prior hash to `atomicWriteFile`.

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
- `src/knowledge/service-supervisor.ts`
- `src/knowledge/substrate.ts`
