<!-- openwiki:v1 {"module":"src/daemon (5/5)","sourcesHash":"7293433fcf6b78c6e3ae09ae230f32492631f9c5f268a4f932a6205874c6edf6","sourceSha":"59b9bd6d8ff248c81b5011e28e43e12ddb18480b","sources":["src/daemon/sessions.ts","src/daemon/siws-step.ts","src/daemon/spawn-env.ts","src/daemon/startup.ts","src/daemon/state-records.ts","src/daemon/swarm-receiver.ts","src/daemon/sweep-roots.ts","src/daemon/switch-receipt.ts","src/daemon/teardown.ts","src/daemon/tool-log.ts","src/daemon/warm-pool-host.ts"]} -->
# src/daemon (5/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase holds the daemon's per-project session registry and health loops, its startup maintenance and teardown, and small adapters for environment filtering, state files, swarm dispatch, binding receipts, tool logging, and the warm sandbox pool.

## Interface

- `src/daemon/sessions.ts` exports `SessionRegistry`, `SessionEntry`, `resolveSelection`, `withSessionLock`, `isSessionLockHeld`, `reserveAdmission`, `settleFailedCreate`, `unboundSnapshot`, `codeOf`, `catalogueCauseOf`, `catalogueCode`, `refreshInputOfSnapshot`, `refreshInputOfThrown`, `SessionHealth`, `HEALTH_PROBE_INTERVAL_MS`, `HEARTBEAT_PROBE_CADENCE`, `DAEMON_REPLY_ALLOWANCE_MS`, `upLockWaitMs`, and `downLockWaitMs`.
- `src/daemon/startup.ts` exports `runStartupMaintenance`, `StartupReport`, `RemovalCause`, `StartupReapSeams`, `startupNoticeOf`, `adoptionVerdictOver`, `startupReapSeamsOver`, `STARTUP_MAINTENANCE_BUDGET_MS`, and `POLICY_SWEEP_MAX_DEPTH`; it re-exports `sweepRootsOf` and `SweepRoots` from `src/daemon/sweep-roots.ts`.
- `src/daemon/sweep-roots.ts` exports `sweepRootsOf` and `tryCanonical`. `src/daemon/teardown.ts` exports `stopSessions`, `closeDataplane`, and `StopSessionsResult`. `src/daemon/state-records.ts` exports `writeStateRecord` and `readStateRecords`.
- `src/daemon/spawn-env.ts` exports `daemonSpawnEnv`. `src/daemon/siws-step.ts` exports `siwsStepOf`. `src/daemon/swarm-receiver.ts` exports `createSwarmReceiver`, `swarmReceiverFor`, `signSwarmCall`, `SwarmReceiver`, `SwarmInvoke`, `SwarmResult`, and `SWARM_ANNOUNCE_MS`.
- `src/daemon/switch-receipt.ts` exports `switchReceiptCheckFor` and `SwitchReceiptCheck`. `src/daemon/tool-log.ts` exports `logToolResult`, `ToolLogScope`, and `ToolLogLine`. `src/daemon/warm-pool-host.ts` exports `warmPoolPolicyOf` and `createDaemonWarmPool`.
- Within the shown code, `runStartupMaintenance` calls the injected `reap`, `hydrate`, `serve`, `onReport`, and optional `reconcileSeed`; `adoptionVerdictOver` returns the verdict function consumed as `StartupReapSeams["verdict"]`; `SessionHealth` calls the injected controller, metrics, logger, audit, reattach, and refresh callbacks.

## Contracts

- `resolveSelection` verifies an existing entry with `verifyPinnedAt` and throws `POLICY_DENIED`/`SANDBOX_NAME_IN_USE` on id mismatch; for a new selection it binds under policy roots, throws `POLICY_DENIED`/`PATH_ESCAPE` outside the ceiling, and throws `SCHEMA_INVALID` when the derived id differs from the selection.
- `withSessionLock` runs immediately when free, otherwise queues FIFO; a waiter whose timer fires is removed and rejects with `TOOL_TIMEOUT` without running its function, and `runHeld` releases the lock in `finally`, granting the next waiter synchronously.
- `reserveAdmission` returns whether the id was uncommitted before reserving. `settleFailedCreate` is a no-op for non-fresh reservations; otherwise it marks unproven when a container may exist or a stored record exists, else releases the reservation, disposes health, deletes the registry entry, and removes the workspace entry.
- `SessionHealth` starts an unref'd 10-second interval only on transition to `active`, stops it on any other transition or `dispose()`, skips overlapping, stopping, or non-active ticks, and resets the healthy-probe counter on failure. Refresh dispatch runs only when `refresh.sessionRefresh === "on"` and `classifyProbeFailure` returns `"refresh"`; revive attempts are single-flight, bounded by `attempts`, and delayed by `delayMs * attempt`.
- `daemonSpawnEnv` copies only exact allowlisted names plus `REALM_HOST_PIN_` and `SWARM_REALM_KEY_` prefixes, skipping `undefined` values. `readStateRecords` skips non-`.json` names, reports unreadable or incomplete records via callback, and treats a missing directory as empty; `writeStateRecord` writes a `0o600` temp file and renames it.
- In `runStartupMaintenance`, a reap failure or a post-reap registry-cleanup failure emits a partial report with `reapFailure` and rethrows, so `serve` is not called; failures in prune, clean-room sweep, temp sweep, audit reconciliation, and hydration are counted in `failures`/`failureCodes` and do not abort the start.
- `swarmReceiverFor` returns `undefined` unless the dataplane flag is `"1"`, the realm matches `[A-Za-z0-9_]{1,64}`, the root is absolute, and the key is at least 32 characters. `switchReceiptCheckFor` returns `undefined` unless `confinement.requireBindingReceipt === true`, and its check returns `undefined` for a missing entry or non-receipt input.
- `stopSessions` disposes health before each bounded controller stop, counts failures, and keeps the first failure code and its cause code.

## Connections

- `src/daemon/sessions.ts` depends on `src/fs/root.ts`, `src/session/paths.ts`, `src/session/store.ts`, `src/session/workspace-registry.ts`, `src/lifecycle/refresh-classify.ts`, `src/core/errors.ts`, `src/core/state-machine.ts`, `src/core/lifecycle-contract.ts`, and types from `src/audit/log.ts`, `src/contract/validate.ts`, `src/observe/metrics.ts`, `src/observe/logger.ts`, and `src/realm/compose.ts`.
- `src/daemon/startup.ts` depends on `src/audit/log.ts`, `src/audit/reconcile.ts`, `src/fs/temp-sweep.ts`, `src/lifecycle/adoption.ts`, `src/lifecycle/session-state.ts`, `src/runtime/driver/sandbox-binding.ts`, `src/runtime/openshell.ts`, `src/runtime/session-execution.ts`, `src/runtime/sweep.ts`, `src/session/reap.ts`, `src/session/store.ts`, `src/session/clean-room-stage.ts`, and `src/session/workspace-registry.ts`.
- `src/daemon/swarm-receiver.ts` invokes `python3 -m swarm.dataplane` via `node:child_process` with a 15-second timeout and 256 KiB buffer. `src/daemon/warm-pool-host.ts` wraps `WarmPool` from `src/session/warm-pool.ts` and writes audit pairs through `src/audit/log.ts`.

## Review notes

- Check lock changes for waiter removal on timeout, timer clearing on grant, and release on both resolve and reject paths.
- Check any change to `upLockWaitMs`, `downLockWaitMs`, probe timing, or heartbeat cadence against the arithmetic in the code, and check that only catalogue codes reach log lines via `catalogueCode`/`catalogueCauseOf`.
- Check startup changes for ordering: owners captured before reap, registry cleanup preserving adopted, kept, and failed-record ids, the shared sweep/audit deadline, and `serve` called only after reap, sweep, and reconciliation.
- Check `src/daemon/sweep-roots.ts` changes for canonical-spelling deduplication, same-device containment, symlink and unresolvable-path handling, and `failureCodes` staying aligned with `failureByRoot`.
- Check `src/daemon/spawn-env.ts` additions against the allowlist model, and `src/daemon/swarm-receiver.ts` changes for exact `pythonJson` formatting, since `signSwarmCall` HMACs its output byte-for-byte.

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
