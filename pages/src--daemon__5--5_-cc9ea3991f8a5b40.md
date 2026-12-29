<!-- openwiki:v1 {"module":"src/daemon (5/5)","sourcesHash":"213c03fc87158ceb6685e225b3a4907b1e7f7017009a2b2178f861188668033f","sourceSha":"f07cdafbecc3bda9d24bcb5f818d2cdfc0a2e8c3","sources":["src/daemon/sessions.ts","src/daemon/siws-step.ts","src/daemon/spawn-env.ts","src/daemon/startup.ts","src/daemon/swarm-receiver.ts","src/daemon/sweep-roots.ts","src/daemon/switch-receipt.ts","src/daemon/teardown.ts","src/daemon/tool-log.ts","src/daemon/warm-pool-host.ts"]} -->
# src/daemon (5/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase holds the daemon's admitted-session state, per-session health and recovery, startup maintenance, shutdown, and daemon-side adapters for environment, logging, receipts, swarm dispatch, and the warm pool.

## Interface

- `src/daemon/sessions.ts` exports `HEALTH_PROBE_INTERVAL_MS` (`10_000`), `HEARTBEAT_PROBE_CADENCE` (`6`), `DAEMON_REPLY_ALLOWANCE_MS` (`5_000`), `upLockWaitMs`, `downLockWaitMs`, `SessionEntry`, `SessionRegistry`, `resolveSelection`, `isSessionLockHeld`, `withSessionLock`, `reserveAdmission`, `settleFailedCreate`, `unboundSnapshot`, `codeOf`, `catalogueCauseOf`, `catalogueCode`, `refreshInputOfSnapshot`, `refreshInputOfThrown`, and `SessionHealth` with its option/policy types. `src/daemon/startup.ts` calls `codeOf` and passes a resolver matching `resolveSelection` into `adoptionVerdictOver`.
- `src/daemon/startup.ts` exports `STARTUP_MAINTENANCE_BUDGET_MS` (`10_000`), `POLICY_SWEEP_MAX_DEPTH` (`2`), `StartupReport`, `RemovalCause`, `StartupReapSeams`, `runStartupMaintenance`, `startupNoticeOf`, `adoptionVerdictOver`, `startupReapSeamsOver`, and re-exports `sweepRootsOf`. No caller is shown in the given sources.
- `src/daemon/sweep-roots.ts` exports `sweepRootsOf`, `tryCanonical`, and `SweepRoots`; `src/daemon/startup.ts` imports and re-exports `sweepRootsOf` and imports `tryCanonical`.
- `src/daemon/siws-step.ts` exports `siwsStepOf`; `src/daemon/spawn-env.ts` exports `daemonSpawnEnv`; neither caller is shown.
- `src/daemon/swarm-receiver.ts` exports `SWARM_ANNOUNCE_MS` (`30_000`), `SwarmResult`, `SwarmInvoke`, `SwarmReceiver`, `signSwarmCall`, `createSwarmReceiver`, and `swarmReceiverFor`; no caller is shown.
- `src/daemon/switch-receipt.ts` exports `SwitchReceiptCheck` and `switchReceiptCheckFor`; `src/daemon/teardown.ts` exports `StopSessionsResult`, `closeDataplane`, and `stopSessions`; `src/daemon/tool-log.ts` exports `ToolLogScope`, `ToolLogLine`, and `logToolResult`; `src/daemon/warm-pool-host.ts` exports `warmPoolPolicyOf`, `DaemonWarmPoolOptions`, and `createDaemonWarmPool`. Their callers are not shown, except `teardown.ts` uses `codeOf` from `src/daemon/sessions.ts`.

## Contracts

- `resolveSelection` in `src/daemon/sessions.ts`: for a registered id it calls `verifyPinnedAt` and throws `POLICY_DENIED`/`SANDBOX_NAME_IN_USE` when `sessionIdOfWorkspace(entry.pinned.realPath)` differs; for an unknown id it binds under policy roots, throws `POLICY_DENIED`/`PATH_ESCAPE` outside `ceiling`, then throws `SCHEMA_INVALID` when the derived id differs.
- `withSessionLock` queues waiters per id in arrival order; a waiter whose `waitMs` timer fires is removed and rejects `TOOL_TIMEOUT` without running `fn`, and release grants the next waiter synchronously. `reserveAdmission` always calls `ledger.reserve` and returns whether the id was previously uncommitted. `settleFailedCreate` returns immediately when `fresh` is false; otherwise it marks unproven if controller state is not `unbound` or a stored record exists, else releases the reservation, disposes health, deletes the registry entry, and removes the workspace entry.
- `SessionHealth` subscribes to `state.transition`, starts an unref'd interval only on transition to `active` if none is armed, stops it on any other target or `dispose()`, and `#tick` returns early when probing, stopping, or not `active`. On error-state probes it resets the healthy count, records failure/heartbeat metrics, and either dispatches refresh only when `refresh.sessionRefresh === "on"`, or calls `#revive`; thrown probes only dispatch refresh. `#refresh` and `#reviveRun` do nothing when dispatch/policy is absent, stopping, or state is not `error`; concurrent revives return the in-flight promise.
- `runStartupMaintenance` in `src/daemon/startup.ts` captures owners, runs the reap, then quarantine prune, registry cleanup, clean-room sweep, two-scope temp sweep, and audit reconciliation, calls `serve()`, hydrates adopted sessions, then drives `reconcileSeed` for kept records and non-active adopted sessions, then reports once. Reap or registry-cleanup failure reports a partial report with `reapFailure` and rethrows; later step failures increment `failures`/`failureCodes` in the report. `maintenanceComplete` requires a finished sweep, no unfinished sweep roots, and complete audit reconciliation.
- `daemonSpawnEnv` copies only exact allowlisted names plus `REALM_HOST_PIN_*` and swarm-key-prefixed names, skipping `undefined` values. `siwsStepOf` returns `undefined` unless params is a record with string `address`, and includes `requestId`/`signature` only when strings. `swarmReceiverFor` returns `undefined` unless dataplane is `"1"`, realm matches its pattern, root is absolute, and the key is at least 32 characters. `switchReceiptCheckFor` returns `undefined` unless `confinement.requireBindingReceipt === true`, and returns a digest only for a held, active session whose receipt verifies. `stopSessions` disposes health, bounds each `controller.stop()` with `withTimeout`, keeps the first failure code and cause, counts failures, and still closes the dataplane. `startupNoticeOf` returns `undefined` unless containers/records were removed or sessions adopted.

## Connections

`src/daemon/sessions.ts` depends on `../fs/root.js`, `../session/paths.js`, `../session/store.js`, `../session/workspace-registry.js`, `../lifecycle/refresh-classify.js`, `../core/errors.js`, `../core/state-machine.js`, and `../core/lifecycle-contract.js`. `src/daemon/startup.ts` depends on `../session/reap.js`, `../session/store.js`, `../fs/temp-sweep.js`, `../audit/reconcile.js`, `../lifecycle/adoption.js`, `../runtime/sweep.js`, `../runtime/session-execution.js`, and `./sweep-roots.js`/`./record-owners.js` via bottom imports. `src/daemon/swarm-receiver.ts` uses `node:child_process` `execFile` on `python3 -m swarm.dataplane`; `src/daemon/warm-pool-host.ts` wraps `../session/warm-pool.js` and writes via `../audit/log.js`.

## Review notes

Check lock-queue changes against timeout removal, synchronous grant, and release-on-settle; check `settleFailedCreate` against every branch of `fresh`, controller state, and stored-record presence. Check `SessionHealth` changes for overlapping ticks, timer arming, refresh-versus-revive routing, and metric/audit pairing. Check `src/daemon/startup.ts` for step order, the shared deadline split between prune, sweep scopes, and reconciliation, dedup/containment of sweep roots, and partial-report fields on reap failure. Check allowlist, gating, and receipt changes for newly copied names or weakened predicates, and `src/daemon/teardown.ts` for first-failure retention across later failures.

<!-- openwiki:generated -->

## Files

- `src/daemon/sessions.ts`
- `src/daemon/siws-step.ts`
- `src/daemon/spawn-env.ts`
- `src/daemon/startup.ts`
- `src/daemon/swarm-receiver.ts`
- `src/daemon/sweep-roots.ts`
- `src/daemon/switch-receipt.ts`
- `src/daemon/teardown.ts`
- `src/daemon/tool-log.ts`
- `src/daemon/warm-pool-host.ts`
