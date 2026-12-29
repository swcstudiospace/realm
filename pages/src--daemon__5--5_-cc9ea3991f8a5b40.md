<!-- openwiki:v1 {"module":"src/daemon (5/5)","sourcesHash":"459453b3006538e5d8688d229efbbb1f3c483207afcd6911eb21eeaf0f21b6ec","sourceSha":"5310ee6a7f0d5f165ba218a1ba00a077369042c7","sources":["src/daemon/sessions.ts","src/daemon/siws-step.ts","src/daemon/spawn-env.ts","src/daemon/startup.ts","src/daemon/state-records.ts","src/daemon/swarm-receiver.ts","src/daemon/sweep-roots.ts","src/daemon/switch-receipt.ts","src/daemon/teardown.ts","src/daemon/tool-log.ts","src/daemon/warm-pool-host.ts"]} -->
# src/daemon (5/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the daemon manages admitted per-project sessions, their health and recovery, startup maintenance and shutdown, and small daemon-side adapters for logging, audit, environment filtering, receipts, state files, warm-pool wiring, and swarm dispatch.

### Interface

- `src/daemon/sessions.ts` exports `SessionRegistry`, `SessionEntry`, `resolveSelection`, `withSessionLock`, `isSessionLockHeld`, `reserveAdmission`, `settleFailedCreate`, `unboundSnapshot`, `codeOf`, `catalogueCauseOf`, `catalogueCode`, `refreshInputOfSnapshot`, `refreshInputOfThrown`, `SessionHealth`, and timeout helpers `upLockWaitMs` and `downLockWaitMs`.
- `src/daemon/startup.ts` exports `runStartupMaintenance`, `startupNoticeOf`, `adoptionVerdictOver`, `startupReapSeamsOver`, `StartupReport`, and re-exports `sweepRootsOf`; `src/daemon/sweep-roots.ts` also exports `tryCanonical` and `SweepRoots`.
- `src/daemon/teardown.ts` exports `stopSessions` and `closeDataplane`; `src/daemon/tool-log.ts` exports `logToolResult`; `src/daemon/state-records.ts` exports `writeStateRecord` and `readStateRecords`.
- `src/daemon/spawn-env.ts` exports `daemonSpawnEnv`; `src/daemon/siws-step.ts` exports `siwsStepOf`; `src/daemon/switch-receipt.ts` exports `switchReceiptCheckFor`; `src/daemon/warm-pool-host.ts` exports `warmPoolPolicyOf` and `createDaemonWarmPool`; `src/daemon/swarm-receiver.ts` exports `signSwarmCall`, `createSwarmReceiver`, and `swarmReceiverFor`.

### Contracts

- `resolveSelection` in `src/daemon/sessions.ts` returns the existing entry after `verifyPinnedAt`, or binds a new workspace under policy roots, checks containment in the ceiling root, and requires the derived session id to match the selection. Mismatches raise `POLICY_DENIED` with `SANDBOX_NAME_IN_USE` or `PATH_ESCAPE`, or `SCHEMA_INVALID`.
- `withSessionLock` grants immediately when free, otherwise queues waiters; a waiter whose timer fires first is removed and rejected with `TOOL_TIMEOUT` without running its function, and release grants the next waiter synchronously.
- `reserveAdmission` reports whether the ledger id was already committed before reserving. `settleFailedCreate` does nothing for a non-fresh reservation, marks an unproven reservation when a container may exist or a stored record exists, otherwise releases the reservation, disposes health, deletes the registry entry, and removes the workspace entry.
- `SessionHealth` starts its unref'd interval only on transitions to `active`, stops on other transitions and on `dispose`, and skips ticks while probing, stopping, or not active. Healthy probes increment a counter reset on failure; every `HEARTBEAT_PROBE_CADENCE` healthy probes emit one heartbeat. Error probes dispatch refresh only when `refresh.sessionRefresh === "on"` and classification returns `refresh`; otherwise they run the bounded single-flight revive path, which sleeps `delayMs * attempt` before each restart attempt and stops on success, stopping, or state change.
- `runStartupMaintenance` in `src/daemon/startup.ts` runs reap, registry cleanup, clean-room sweep, temp sweep, audit reconciliation, `serve()`, hydration, reconcile seeding, then one report. Reap or registry-cleanup failure emits a partial report and rethrows; later step failures are counted in `failures` and `failureCodes`. Sweep and reconciliation share the deadline derived from `budgetMs`, with unfinished roots and files reported.
- `daemonSpawnEnv` in `src/daemon/spawn-env.ts` copies only exact allowlisted names plus `REALM_HOST_PIN_` and swarm-key prefixed names, skipping `undefined` values. `siwsStepOf` in `src/daemon/siws-step.ts` returns `undefined` unless params are a record with a string `address`, and includes `requestId` or `signature` only when each is a string.
- `writeStateRecord` in `src/daemon/state-records.ts` writes `${file}.tmp` then renames it over the target; `readStateRecords` returns complete `.json` records, calls `unreadable` for unreadable, malformed, or incomplete files, and treats a missing directory as empty without calling `unreadable`.
- `switchReceiptCheckFor` in `src/daemon/switch-receipt.ts` returns `undefined` unless `confinement.requireBindingReceipt === true`, and its check returns the receipt digest only when the session exists, the receipt is well-formed, and `verifyBindingReceipt` accepts it.
- `stopSessions` in `src/daemon/teardown.ts` disposes health before each bounded controller stop, keeps the first failure code and cause, counts failures, and always calls `closeDataplane`, which closes runtime then dataplane.
- `swarmReceiverFor` in `src/daemon/swarm-receiver.ts` returns `undefined` unless the dataplane flag, realm name shape, absolute swarm root, and key length checks pass; child invocation uses only `PATH` and `HOME`, and spawn or JSON-parse failure rejects with `REALM_NOT_ACTIVE` caused by `MCP_INPUT_FAILED`.

### Connections

- `src/daemon/sessions.ts` depends on `src/fs/root.ts`, `src/session/paths.ts`, `src/session/store.ts`, `src/session/workspace-registry.ts`, `src/lifecycle/refresh-classify.ts`, `src/observe/metrics.ts`, and the daemon admission and channel types.
- `src/daemon/startup.ts` depends on audit reconciliation, temp and clean-room sweeps, adoption hydration, selective reap, session store, workspace registry, and `src/daemon/sweep-roots.ts` for sweep-root binding and deduplication.
- `src/daemon/sweep-roots.ts` binds roots through `src/fs/root.ts` and deduplicates by canonical spelling, containment, and same-device relation, keeping roots whose device relation is unknown.
- `src/daemon/warm-pool-host.ts` binds `src/session/warm-pool.ts` to daemon metrics, logging, audit append, policy, and admission counts. `src/daemon/swarm-receiver.ts` shells to `python3 -m swarm.dataplane` with HMAC-SHA256 signatures from `signSwarmCall`.

### Review notes

- Check changes to lock queueing, timeout arithmetic, admission freshness, and `settleFailedCreate` branches against registry, ledger, container, and workspace-entry state together.
- Check health changes for tick overlap, timer arming, heartbeat cadence, refresh-versus-revive dispatch, and single-flight revive clearing.
- Check startup changes for step order, shared-deadline accounting, truncation reporting, registry survival for adopted, kept, and failed records, and report-field completeness.
- Check sweep-root changes for canonical deduplication, symlink spelling, absent-root handling, and same-device containment, including roots kept when device lookup fails.
- Check allowlist, receipt, SIWS, swarm env gating, and log or audit field changes for newly exposed names, free-text reasons, or missing conditional fields.

<!-- openwiki:generated -->

## Files

- `src/daemon/sessions.ts`
- `src/daemon/siws-step.ts`
- `src/daemon/spawn-env.ts`
- `src/daemon/startup.ts`
- `src/daemon/state-records.ts`
- `src/daemon/swarm-receiver.ts`
- `src/daemon/sweep-roots.ts`
- `src/daemon/switch-receipt.ts`
- `src/daemon/teardown.ts`
- `src/daemon/tool-log.ts`
- `src/daemon/warm-pool-host.ts`
