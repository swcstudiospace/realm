<!-- openwiki:v1 {"module":"src/lifecycle","sourcesHash":"6a53b2448d9edd736b300ab0e31c926c84c354c49ccd5d71d8cd916b3ab74569","sourceSha":"7147ff8103ae34007b257efcf0b8c1abc8115544","sources":["src/lifecycle/adoption.ts","src/lifecycle/bounds.ts","src/lifecycle/conformance.ts","src/lifecycle/controller.ts","src/lifecycle/mutation-gate.ts","src/lifecycle/refresh-classify.ts","src/lifecycle/session-state.ts"]} -->
# src/lifecycle

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module owns per-session container lifecycle: startup, hydration, probe, refresh, stop, and destroy, plus the bounds and cross-state rules those operations enforce.

## Interface

`src/lifecycle/controller.ts` exports `LifecycleDeps` and `LifecycleController`. The controller exposes `snapshot()`, `mutationGate()`, `create(workspaceRoot, opts?)`, `start()`, `probe()`, `refresh(reason)`, `hydrate(containerId)`, `stop()`, `destroy()`, `attach(id)`, `detach(id)`, `attachments()`, `releaseBinding()`, `bindingIdentity()`, `denialCause()`, and an `events` bus. Within the given source, `mutationGate()` calls `gateMutation` in `src/lifecycle/mutation-gate.ts`, and `hydrate()` is the per-session operation wrapped by `hydrateAdopted` in `src/lifecycle/adoption.ts`.

`src/lifecycle/adoption.ts` exports `hydrateAdopted(adopted, hydrate, budgetMs, pending)`, returning the count of sessions whose snapshot is not `active`.

`src/lifecycle/bounds.ts` exports `TEARDOWN_TIMEOUT_MS` and `HYDRATE_CONCURRENCY`.

`src/lifecycle/conformance.ts` exports `CONFORMANCE_TABLE_VERSION`, `CONFORMANCE_RULES`, `FsmCombination`, `ConformanceRule`, `findViolation(combination)`, and `isCombinationAllowed(combination)`.

`src/lifecycle/mutation-gate.ts` exports `GateOutcome`, `GatedResult`, `gateMutation(policy, state, context?)`, and `runGatedMutation(gate, fn)`.

`src/lifecycle/refresh-classify.ts` exports `IDENTITY_DENIED`, `IdentityDeniedCode`, `DenialCode`, `RefreshDecision`, `ClassifyProbeFailureInput`, and `classifyProbeFailure(input)`.

`src/lifecycle/session-state.ts` exports `isLiveState(state)` and `storedPinOf(stateDir, sessionId, workspaceRoot)`, the latter used via the controller's pinned-root checks.

## Contracts

`hydrateAdopted` runs at most `min(HYDRATE_CONCURRENCY, adopted.length)` workers, races each hydration against `budgetMs` via `withTimeout(..., "STARTUP_BUDGET_EXCEEDED")`, converts any rejection to `undefined`, counts non-`active` results as failed, and deletes each `sessionId` from `pending` once its hydration settles.

`src/lifecycle/bounds.ts` sets `HYDRATE_CONCURRENCY` to 4 and `TEARDOWN_TIMEOUT_MS` to `SESSION_END_WORST_CASE_MS + 3_000`.

`findViolation` returns `unknown-dimension` when any dimension is outside its state family; otherwise it returns the first matching rule in `CONFORMANCE_RULES` order, or `null`. `isCombinationAllowed` is exactly `findViolation(...) === null`.

`classifyProbeFailure` applies fixed precedence: `gatewayAnswers !== true` yields `transient`; then `denialCode === IDENTITY_DENIED` yields `refresh`; then a listed sandbox yields `hydrate` only for `probeOutcome === "unhealthy"`, otherwise `transient`; then an unlisted sandbox yields `refresh`; anything else yields `transient`.

In `LifecycleController`, `create`, `start`, `refresh`, and `hydrate` throw `REALM_STOPPING` in `stopping`; `start` and `refresh` throw `REALM_UNBOUND` when unbound or recordless. `create` verifies the workspace with `verifyPinnedAt` before taking the binding and before state changes, refuses a mismatched recorded workspace with `POLICY_DENIED`, returns the current snapshot when live (`connecting` or `active`), persists the record before the port create, and persists `active` before transitioning to `active`. Startup work uses one deadline from `policy.startupBudgetMs`, checks it after synchronous steps, and races port calls against the remaining time. A non-`RealmError` port failure is mapped by `portFailureCode` to `OPENSHELL_START_FAILED`; the raw error is not retained. Stale-container recovery applies only to a recorded container whose start failed with that code, destroys it once, clears the record, and creates once per call. `probe` applies results only in `active` and only when `lifeEpoch` is unchanged. `refresh` is a no-op unless `policy.sessionRefresh === "on"` and the classifier returns `refresh`, shares one in-flight promise across concurrent callers, and increments `generation` by one only on the successful active persist. Teardown races port calls against `teardownTimeoutMs ?? TEARDOWN_TIMEOUT_MS`; `teardownCall` rethrows `RealmError`s and maps other failures to `REALM_STOPPING`. `stop` and `destroy` reclaim pending creates and pending starts, track background work in `orphans`/`recoveryDestroy`, and keep failures in `orphanFailure` for the next destroy. Ownership is guarded by `lifeEpoch` through `ownsStartup(epoch)`: a superseded startup persists and transitions nothing further.

`gateMutation` returns `refused` with `REALM_NOT_ACTIVE`, `rule`, and `tableVersion` when a supplied context violates conformance; otherwise it maps `decideMutation` results to `proceed`, `proceed-with-warning`, or `refused`. `runGatedMutation` invokes `fn` only when not refused.

## Connections

`src/lifecycle/controller.ts` depends on `../core/state-machine.js`, `../core/errors.js`, `../core/timeout.js`, `../core/events.js`, `../core/ports.js`, `../contract/validate.js`, `../fs/locks.js`, `../fs/root.js`, `../session/store.js`, `../session/checkpoint-lock.js`, `../session/workspace-binding.js`, `../session/runner-record.js`, `../session/paths.js`, `../session/proc-identity.js`, `../runtime/openshell.js`, and `../audit/log.js`. `src/lifecycle/conformance.ts` depends only on `../machine/states.js`, `../core/states.js`, and `../session/graph-states.js`. `src/lifecycle/mutation-gate.ts` depends on `../contract/validate.js`, `../core/policy.js`, `../core/states.js`, and `./conformance.js`. `src/lifecycle/adoption.ts` depends on `../core/timeout.js`, `../core/state-machine.js`, and `./bounds.js`. `src/lifecycle/bounds.ts` depends on `../runtime/teardown-stages.js`.

## Review notes

Check epoch and ownership paths (`lifeEpoch`, `ownsStartup`, `pendingCreate`, `pendingStarts`, `orphans`, `recoveryDestroy`) for any new await, since a missed check lets a superseded startup write state. Check persist ordering: record before port create, `active` record before the `active` transition, and `containerId` updates at settle time. Check that binding acquisition, release on create failure, and release on destroy stay paired. Check refresh for the policy gate, single-flight clearing, denial consumption in `withDenial`, and generation advancing only on success. When editing `CONFORMANCE_RULES`, preserve citation order and consider `CONFORMANCE_TABLE_VERSION`; when editing `classifyProbeFailure`, preserve the precedence chain, since earlier branches dominate later ones.

<!-- openwiki:generated -->

## Files

- `src/lifecycle/adoption.ts`
- `src/lifecycle/bounds.ts`
- `src/lifecycle/conformance.ts`
- `src/lifecycle/controller.ts`
- `src/lifecycle/mutation-gate.ts`
- `src/lifecycle/refresh-classify.ts`
- `src/lifecycle/session-state.ts`
