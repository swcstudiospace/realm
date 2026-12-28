<!-- openwiki:v1 {"module":"src/daemon (5/5)","sourcesHash":"eee205b25091b38f9670aa41a75e59b0974a37045bc995ce1635e4df2dcb5018","sourceSha":"a593606b9042069503935172af870575ec152027","sources":["src/daemon/startup.ts","src/daemon/sweep-roots.ts","src/daemon/switch-receipt.ts","src/daemon/teardown.ts","src/daemon/tool-log.ts","src/daemon/warm-pool-host.ts"]} -->
# src/daemon (5/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/daemon` runs startup maintenance and shutdown for admitted sessions, plus daemon-side wiring for tool logging, binding-receipt checks, and the warm sandbox pool.

## Interface

- `src/daemon/startup.ts` exports `STARTUP_MAINTENANCE_BUDGET_MS` (`10000`), `POLICY_SWEEP_MAX_DEPTH` (`2`), `StartupReport`, `RemovalCause`, `StartupReapSeams`, `runStartupMaintenance(deps)`, `startupNoticeOf(report)`, `AdoptionVerdictDeps`, `adoptionVerdictOver(deps)`, `startupReapSeamsOver(libpod, verdict, deleteGatewaySandbox?)`, and re-exports `sweepRootsOf`/`SweepRoots` from `src/daemon/sweep-roots.ts`.
- `src/daemon/sweep-roots.ts` exports `sweepRootsOf(workspaceRoots, stateDir, deviceOf?, includeStateRoots?)`, `tryCanonical(candidate)`, and `SweepRoots`.
- `src/daemon/switch-receipt.ts` exports `SwitchReceiptCheck` and `switchReceiptCheckFor(policy, stateDir, registry, now?, authority?)`.
- `src/daemon/teardown.ts` exports `StopSessionsResult` and `stopSessions(entries, boundMs)`.
- `src/daemon/tool-log.ts` exports `ToolLogScope`, `ToolLogLine`, and `logToolResult(logger, scope, line)`.
- `src/daemon/warm-pool-host.ts` exports `warmPoolPolicyOf(policy)`, `DaemonWarmPoolOptions`, and `createDaemonWarmPool(options)`, returning `{pool, slotIds, evictFor}`. No external caller is shown in the supplied sources; internal use includes `runStartupMaintenance` calling `sweepRootsOf`, `sweepOrphanTempFiles`, `reconcileAuditLogs`, `hydrateAdopted`, and `deps.serve`/`deps.hydrate`/`deps.reconcileSeed`.

## Contracts

- `runStartupMaintenance` orders work as: capture record owners, selective reap, quarantine prune, workspace-registry cleanup, clean-room stage sweep, two-scope orphan temp sweep, audit reconciliation, `deps.serve()`, adopted-session hydration, reconcile seed, then `deps.onReport`. A reap throw or registry-cleanup throw calls `onReport(failedStartReport(...))` with `reapFailure`, `failures: 1`, empty `failureCodes`, and rethrows; `serve` is not reached on that path.
- Later failures increment `failures` and append catalogue codes to `failureCodes` without rethrowing. `maintenanceComplete` is `sweepFinished && unfinishedSweepRoots.length === 0 && auditComplete`. Depth-truncated bounded roots are added to `unfinishedSweepRoots`.
- The prune, temp sweep, and audit reconciliation share deadlines derived from `deps.budgetMs` after the reap; repeated monotonic-clock throws are converted to `STARTUP_BUDGET_EXCEEDED` counts in the shown branches. A prune result that is not a non-negative integer throws `SCHEMA_INVALID` into the local catch.
- Registry entries survive for adopted, kept, and reap-failed session ids in `survivingIds`; other listed ids are removed. Adopted ids are added to `deps.pending` before hydration.
- `sweepRootsOf` skips only `ENOENT` paths, keeps roots whose `bindRoot` fails as unbound `roots` entries with `failureByRoot` codes, deduplicates by canonical spelling except symlinks/unresolvable paths keyed by raw spelling, and drops contained roots only when device relation is known and same.
- `switchReceiptCheckFor` returns `undefined` unless `policy.confinement?.requireBindingReceipt === true`; the returned check returns `receipt.digest` only when a registry entry exists, `isBindingReceipt(receipt)` holds, and `verifyBindingReceipt` accepts with `bindingLive` from `snapshot().state === "active"`.
- `stopSessions` disposes `health` before each `controller.stop()` under `withTimeout(..., boundMs, "REALM_STOPPING")`, counts every rejection, and keeps only the first `failure`/`causeCode`.
- `logToolResult` emits one `logger.info("tool.result", ...)` per call, omitting `upId`/`graphId`/`tenancyKind`/`code`/`causeCode` keys when undefined.
- `warmPoolPolicyOf` returns `policy.warmPool ?? {size: 0, maxAgeMs: 300_000}`. `evictFor` returns whether `pool.evictOne(...)` returned a slot and schedules `pool.kick()` via `setImmediate` only after an eviction.

## Connections

- `src/daemon/startup.ts` depends on `src/session/reap.ts`, `src/session/store.ts`, `src/fs/temp-sweep.ts`, `src/audit/reconcile.ts`, `src/audit/log.ts`, `src/lifecycle/adoption.ts`, `src/runtime/sweep.ts`, `src/runtime/session-execution.ts`, `src/runtime/openshell.ts`, and local `src/daemon/sweep-roots.ts`/`src/daemon/record-owners.ts` (imported at the end of the supplied text).
- `src/daemon/sweep-roots.ts` depends on `src/fs/root.ts`, `src/fs/canonicalize.ts`, and `src/session/paths.ts`.
- `src/daemon/switch-receipt.ts` depends on `src/core/binding-receipt.ts` and `src/cli/receipt-authority.ts`; `src/daemon/teardown.ts` on `src/core/timeout.ts`; `src/daemon/warm-pool-host.ts` on `src/session/warm-pool.ts`, `src/audit/log.ts`, `src/observe/metrics.ts`, and `src/observe/ids.ts`.

## Review notes

- Check deadline arithmetic and any change to budget splitting, because prune, both sweep scopes, and audit reconciliation derive separate deadlines from one anchor and several branches synthesize `STARTUP_BUDGET_EXCEEDED`.
- Check deduplication keys in the sweep/audit callback and in `sweepRootsOf`: canonical path, `dev:ino`, basename, raw symlink spelling, and same-device containment all affect whether removals, audit lines, failures, or roots are counted once.
- Check `survivingIds`, `deps.pending`, `hydrationStates`, and seed ordering when reap outcomes change; kept records precede non-`active` adopted sessions in `seedIds`.
- Check that `serve()` remains after sweep/reconciliation and before hydration, and that failure paths still call `onReport` exactly once in the shown code.
- Check receipt and teardown changes against their narrow returns: receipt checks return only a digest or `undefined`, and teardown preserves first-failure semantics while continuing through remaining entries.

<!-- openwiki:generated -->

## Files

- `src/daemon/startup.ts`
- `src/daemon/sweep-roots.ts`
- `src/daemon/switch-receipt.ts`
- `src/daemon/teardown.ts`
- `src/daemon/tool-log.ts`
- `src/daemon/warm-pool-host.ts`
