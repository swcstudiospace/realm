<!-- openwiki:v1 {"module":"src/lifecycle","sourcesHash":"3570a5a32c6f377718fc393178efe12e9f1a365fbcd5faee71a35010f732b01c","sourceSha":"4548e97512c28b602bb631fa32869ff9ffa25585","sources":["src/lifecycle/adoption.ts","src/lifecycle/bounds.ts","src/lifecycle/conformance.ts","src/lifecycle/controller.ts","src/lifecycle/mutation-gate.ts","src/lifecycle/refresh-classify.ts","src/lifecycle/session-state.ts"]} -->
# src/lifecycle

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module owns per-session lifecycle transitions, bounded startup and teardown, hydration of adopted sessions, and synchronous checks for mutation and cross-state consistency.

## Interface

- `src/lifecycle/adoption.ts` exports `hydrateAdopted(adopted, hydrate, budgetMs, pending)`, which runs the supplied `hydrate` callback and resolves with the count of sessions whose result was not `active`.
- `src/lifecycle/bounds.ts` exports `TEARDOWN_TIMEOUT_MS` and `HYDRATE_CONCURRENCY`, set to `4`.
- `src/lifecycle/conformance.ts` exports `CONFORMANCE_TABLE_VERSION` (`"1"`), `CONFORMANCE_RULES`, `FsmCombination`, `ConformanceRule`, `findViolation`, and `isCombinationAllowed`.
- `src/lifecycle/controller.ts` exports `LifecycleDeps` and `LifecycleController`. Its public surface is `events`, `snapshot`, `mutationGate`, `create`, `releaseBinding`, `bindingIdentity`, `start`, `probe`, `refresh`, `hydrate`, `attach`, `detach`, `attachments`, `stop`, `destroy`, and `denialCause`. Within the shown code, `mutationGate` calls `gateMutation`, `refresh` calls `classifyProbeFailure`, and `hydrateAdopted` is supplied a hydrate callback rather than calling the controller directly.
- `src/lifecycle/mutation-gate.ts` exports `GateOutcome`, `GatedResult`, `gateMutation`, and `runGatedMutation`.
- `src/lifecycle/refresh-classify.ts` exports `IDENTITY_DENIED`, `IdentityDeniedCode`, `DenialCode`, `RefreshDecision`, `ClassifyProbeFailureInput`, and `classifyProbeFailure`.
- `src/lifecycle/session-state.ts` exports `isLiveState` and `storedPinOf`.

## Contracts

- `hydrateAdopted` in `src/lifecycle/adoption.ts` starts at most `HYDRATE_CONCURRENCY` workers, wraps each hydration in `withTimeout(..., budgetMs, "STARTUP_BUDGET_EXCEEDED")`, converts rejection or timeout to `undefined`, counts any non-`active` result as failed, and deletes the session id from `pending` after that attempt settles.
- `TEARDOWN_TIMEOUT_MS` in `src/lifecycle/bounds.ts` is `SESSION_END_WORST_CASE_MS + 3_000`.
- `findViolation` in `src/lifecycle/conformance.ts` returns `unknown-dimension` when any dimension is outside its state family, otherwise returns the first matching rule in `CONFORMANCE_RULES` order, or `null`. Rules forbid, among others, `ready` without an `active` session, `running` work without an `active` session, and inconsistent `root`/`graph` pairs such as `reconciled` with `conflicted`.
- `LifecycleController.create` in `src/lifecycle/controller.ts` verifies the workspace with `verifyPinnedAt` before acquiring a binding, throws `POLICY_DENIED` when `statSync` fails or a bound record names another workspace, returns the current snapshot for `connecting`/`active`, throws `REALM_STOPPING` from `stopping`, persists before the port create, and routes failures through `failCreate`. Non-`RealmError` startup failures become `OPENSHELL_START_FAILED`; a recorded container that fails start with that code is destroyed and replaced once per call.
- `start` throws `REALM_UNBOUND` in `unbound` or when no record exists, throws `REALM_STOPPING` in `stopping`, returns the snapshot outside `error`, and otherwise re-enters `create` with the recorded workspace. `probe` acts only in `active`, throws `SCHEMA_INVALID` when the record has no container id, ignores results whose life epoch changed, and moves to `error` on `unhealthy` or port failure.
- `refresh` returns the snapshot unless `policy.sessionRefresh === "on"` and `classifyProbeFailure` returns `"refresh"`; concurrent calls share `refreshInFlight`. A successful refresh persists `generation + 1`; intermediate persists keep the stored generation.
- `hydrate` throws `SCHEMA_INVALID` unless the record names the supplied container id, returns the snapshot for live states, verifies the pinned workspace, requires `proveRunnerStopped` to succeed, and on failure transitions to `error` and attempts survivor removal. `stop` and `destroy` throw or surface `REALM_STOPPING` on teardown failure and leave state `stopping`; `destroy` releases locks and binding in a `finally` around `destroyRecorded`, then transitions to `unbound` and deletes the record.
- `gateMutation` in `src/lifecycle/mutation-gate.ts` checks conformance first when context is supplied and refuses with `REALM_NOT_ACTIVE` plus rule and table version, otherwise maps `decideMutation` to proceed, proceed-with-warning, or refused. `runGatedMutation` does not call `fn` when refused.
- `classifyProbeFailure` in `src/lifecycle/refresh-classify.ts` is total: non-answering gateway returns `transient`, then `IDENTITY_DENIED` returns `refresh`, then listed sandbox with `unhealthy` returns `hydrate`, unlisted sandbox returns `refresh`, and all remaining cases return `transient`.
- `isLiveState` in `src/lifecycle/session-state.ts` is true only for `connecting` and `active`. `storedPinOf` throws `SCHEMA_INVALID` when the workspace entry is missing and otherwise returns `verifyPinnedAt` on a `PinnedRoot` built from the stored root, device, and inode.

## Connections

- `src/lifecycle/adoption.ts` depends on `StateSnapshot`, `withTimeout`, and `HYDRATE_CONCURRENCY`.
- `src/lifecycle/bounds.ts` depends on `SESSION_END_WORST_CASE_MS` from `src/runtime/teardown-stages.ts`.
- `src/lifecycle/conformance.ts` depends on machine states, core session states, and graph/root state types.
- `src/lifecycle/controller.ts` depends on audit logging, policy and tenancy types, core errors/events/ports/state machine/timeout, filesystem locks and pinned roots, the OpenShell sandbox name, session store/paths/binding/checkpoint lock/runner record/process identity, and the lifecycle bounds, gate, classifier, and session-state helpers.
- `src/lifecycle/mutation-gate.ts` depends on contract policy types, core mutation decision and states, and `src/lifecycle/conformance.ts`.
- `src/lifecycle/refresh-classify.ts` depends only on core error and probe types.
- `src/lifecycle/session-state.ts` depends on core errors and snapshots, pinned roots, and the workspace registry.

## Review notes

- Check epoch and ownership changes in `src/lifecycle/controller.ts`: `lifeEpoch`, `ownsStartup`, `pendingCreate`, `pendingStarts`, `orphans`, `recoveryDestroy`, and `orphanFailure` interact across create, hydrate, refresh, stop, and destroy.
- Check that every persisted write in `createHeld`, `hydrateHeld`, and `refreshHeld` happens before the corresponding in-memory transition, and that `containerId` is updated when a port call settles rather than after later writes.
- Check timeout mapping: startup paths use `STARTUP_BUDGET_EXCEEDED`, teardown paths use `REALM_STOPPING`, and non-`RealmError` port failures are reduced by `portFailureCode` without attaching the raw error.
- Check binding acquisition and release on create failure, destroy, and refresh reuse of the held binding and pinned root.
- Check rule order and `CONFORMANCE_TABLE_VERSION` together in `src/lifecycle/conformance.ts`; the first matching rule is the cited one.
- Check classifier precedence in `src/lifecycle/refresh-classify.ts` before changing refresh behaviour, especially gateway-down dominance over denial and listed-sandbox handling.

<!-- openwiki:generated -->

## Files

- `src/lifecycle/adoption.ts`
- `src/lifecycle/bounds.ts`
- `src/lifecycle/conformance.ts`
- `src/lifecycle/controller.ts`
- `src/lifecycle/mutation-gate.ts`
- `src/lifecycle/refresh-classify.ts`
- `src/lifecycle/session-state.ts`
