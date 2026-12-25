<!-- openwiki:v1 {"module":"src/lifecycle","sourcesHash":"eaa4bab8b29d2eea993842b9ab7d27a5d525b52468f6a7e8b91ab47e08367b4b","sourceSha":"21168a1ef876ead69cce7ae8c64d695986cf5461","sources":["src/lifecycle/adoption.ts","src/lifecycle/bounds.ts","src/lifecycle/conformance.ts","src/lifecycle/controller.ts","src/lifecycle/mutation-gate.ts","src/lifecycle/refresh-classify.ts","src/lifecycle/session-state.ts"]} -->
# src/lifecycle

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module owns per-session lifecycle control: container creation, start, probe, hydration, refresh, stop, destroy, and the gates and bounds applied to those operations.

## Interface

`src/lifecycle/adoption.ts` exports `hydrateAdopted(adopted, hydrate, budgetMs, pending)`, which runs the supplied `hydrate` callback for adopted sessions and returns the count whose snapshot state is not `"active"`.

`src/lifecycle/bounds.ts` exports `TEARDOWN_TIMEOUT_MS` and `HYDRATE_CONCURRENCY` (`4`).

`src/lifecycle/conformance.ts` exports `CONFORMANCE_TABLE_VERSION` (`"1"`), `CONFORMANCE_RULES`, `FsmCombination`, `ConformanceRule`, `findViolation(combination)`, and `isCombinationAllowed(combination)`.

`src/lifecycle/controller.ts` exports `LifecycleDeps` and `LifecycleController`, with public `events`, `snapshot()`, `mutationGate()`, `create(workspaceRoot, opts?)`, `releaseBinding()`, `bindingIdentity()`, `start()`, `probe()`, `refresh(reason)`, `hydrate(containerId)`, `denialCause()`, `attach(id)`, `detach(id)`, `attachments()`, `stop()`, and `destroy()`. Within this source, `mutationGate()` calls `gateMutation` without context; `refresh()` calls `classifyProbeFailure`; `gateMutation` in `src/lifecycle/mutation-gate.ts` calls `findViolation` when context is supplied.

`src/lifecycle/mutation-gate.ts` exports `GateOutcome`, `GatedResult`, `gateMutation(policy, state, context?)`, and `runGatedMutation(gate, fn)`. `src/lifecycle/refresh-classify.ts` exports `IDENTITY_DENIED`, `IdentityDeniedCode`, `DenialCode`, `RefreshDecision`, `ClassifyProbeFailureInput`, and `classifyProbeFailure(input)`. `src/lifecycle/session-state.ts` exports `isLiveState(state)` and `storedPinOf(stateDir, sessionId, workspaceRoot)`.

## Contracts

`hydrateAdopted` starts `min(HYDRATE_CONCURRENCY, adopted.length)` workers sharing one index counter; each hydration is wrapped in `withTimeout(..., budgetMs, "STARTUP_BUDGET_EXCEEDED")`, errors are caught to `undefined`, non-`"active"` results increment the failure count, and `pending.delete(sessionId)` runs after each settle.

`TEARDOWN_TIMEOUT_MS` is `SESSION_END_WORST_CASE_MS + 3_000` from `src/lifecycle/bounds.ts`.

`findViolation` returns `{rule:"unknown-dimension", tableVersion}` if any dimension is outside `MACHINE_STATES`, `STATES`, or the local frozen graph/root lists; otherwise it returns the first matching rule in `CONFORMANCE_RULES`, or `null`. Rules forbid, among others, `machine==="ready"` without `session==="active"`, `graph==="running"` without `"active"`, and conflicting graph/root pairs. `isCombinationAllowed` is exactly `findViolation(...)===null`.

`LifecycleController.create` runs under `withStartLock`, verifies the pinned root via `verifyPinnedAt` before binding, acquires the workspace binding if absent, and releases it if `createHeld` throws. In `createHeld`, `"stopping"` throws `REALM_STOPPING`; a mismatched recorded workspace when a container exists or state is live throws `POLICY_DENIED`; live states (`"connecting"`/`"active"` per `isLiveState`) return the current snapshot. Startup uses one deadline from `policy.startupBudgetMs`, checks it after synchronous steps, races port calls with remaining time, persists before transitioning to `"active"`, and routes failures through `failCreate`, which transitions to `"error"` only if `ownsStartup(epoch)` still holds. The only stale-container recovery shown is for a previously recorded container failing with `OPENSHELL_START_FAILED`, replaced once per call. Non-`RealmError` failures in create/probe paths are converted using `PORT_FAILURE_CODE` (`"OPENSHELL_START_FAILED"`); `portFailureCode` keeps a `RealmError.code`, otherwise returns that code.

`start()` throws `REALM_UNBOUND` in `"unbound"` with no record, `REALM_STOPPING` in `"stopping"`, returns the snapshot outside `"error"`, and otherwise re-enters `create(record.workspaceRoot)`. `probe()` acts only in `"active"`, throws `SCHEMA_INVALID` if no `containerId` is recorded, applies an `"unhealthy"` result only when epoch and live-service state still match, and otherwise routes errors via `enterError`.

`refresh()` returns the snapshot unless `policy.sessionRefresh==="on"` and `classifyProbeFailure(withDenial(reason))==="refresh"`; concurrent calls share `refreshInFlight`. `refreshHeld` throws `REALM_STOPPING`/`REALM_UNBOUND` for those states, returns the snapshot in `"connecting"`, moves `"active"` to `"error"` first, audits `refresh.begin`/`refresh.end` with one correlation id, and persists `priorGeneration+1` only on the successful active write.

`hydrate()` runs under `withStartLock`. `hydrateHeld` throws `REALM_STOPPING` in `"stopping"`, `SCHEMA_INVALID` if the record is missing or names another `containerId`, returns live snapshots unchanged, verifies the pinned workspace, proves the prior runner stopped via `proveRunnerStopped()`, starts the recorded container, and on failure calls `failHydrate`, which transitions to `"error"` and attempts survivor removal. A backstop timer armed for `startupBudgetMs` also routes expiry through `failHydrate`.

`stop()` clears attachments and returns in `"unbound"`, returns in `"stopping"`, otherwise enters `"stopping"`, tears down the recorded/pending containers, then transitions to `"unbound"` only if still `"stopping"`. `destroy()` enters `"stopping"` unless `"unbound"`, tears down, waits for orphans, destroys the recorded container, releases locks and binding in a `finally`, transitions to `"unbound"`, deletes the record, and clears attachments. Teardown port calls go through `teardownCall`, which maps non-`RealmError` failures to `REALM_STOPPING`. Background failures are stored in `orphanFailure`; `destroyRecorded` retries a recorded container, clears the failure on success, throws with the prior failure as cause on repeated failure, and throws `REALM_STOPPING` with that cause when no container remains.

`classifyProbeFailure` precedence is: `gatewayAnswers!==true` → `"transient"`; `denialCode===IDENTITY_DENIED` → `"refresh"`; `sandboxListed===true` → `"hydrate"` only for `probeOutcome==="unhealthy"`, else `"transient"`; `sandboxListed===false` → `"refresh"`; otherwise `"transient"`.

`gateMutation` returns `refused` with `REALM_NOT_ACTIVE`, `rule`, and `tableVersion` on a conformance violation, otherwise maps `decideMutation` results to `proceed`, `proceed-with-warning`, or `refused`. `runGatedMutation` does not call `fn` when refused. `storedPinOf` throws `SCHEMA_INVALID` when the workspace entry is absent, otherwise returns `verifyPinnedAt(new PinnedRoot(entry.workspaceRoot, entry.dev, entry.ino), workspaceRoot)`.

## Connections

`src/lifecycle/controller.ts` depends on `../core/state-machine.js`, `../core/timeout.js`, `../core/errors.js`, `../core/events.js`, `../core/ports.js`, `../contract/validate.js`, `../audit/log.js`, `../fs/locks.js`, `../fs/root.js`, `../runtime/openshell.js`, `../session/checkpoint-lock.js`, `../session/paths.js`, `../session/workspace-binding.js`, `../session/store.js`, `../session/proc-identity.js`, `../session/runner-record.js`, plus `src/lifecycle/bounds.ts`, `src/lifecycle/mutation-gate.ts`, `src/lifecycle/refresh-classify.ts`, and `src/lifecycle/session-state.ts`. `src/lifecycle/conformance.ts` imports only the machine/session state tables and graph-state types shown. `src/lifecycle/mutation-gate.ts` imports contract/core policy modules and `src/lifecycle/conformance.ts`.

## Review notes

Check changes to epoch handling (`lifeEpoch`, `ownsStartup`), pending create/start ownership (`pendingCreate`, `pendingStarts`, `orphans`, `recoveryDestroy`), and `orphanFailure` propagation, since these decide whether stale async results mutate state or records. Check persist-before-transition ordering and that `containerId` updates happen when port calls settle. Check any change to `CONFORMANCE_RULES` order, frozen state lists, `classifyProbeFailure` precedence, timeout bounds, binding release paths, runner-proof failure handling, and the single generation increment in refresh.

<!-- openwiki:generated -->

## Files

- `src/lifecycle/adoption.ts`
- `src/lifecycle/bounds.ts`
- `src/lifecycle/conformance.ts`
- `src/lifecycle/controller.ts`
- `src/lifecycle/mutation-gate.ts`
- `src/lifecycle/refresh-classify.ts`
- `src/lifecycle/session-state.ts`
