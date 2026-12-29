<!-- openwiki:v1 {"module":"src (2/2)","sourcesHash":"c99180c88f9e7a1b37fa9e8483426cedd0009233c6893656eab865ebca19eff9","sourceSha":"59b9bd6d8ff248c81b5011e28e43e12ddb18480b","sources":["src/machine/lifecycle.ts","src/machine/states.ts","src/realm/compose.ts","src/realm/heal-seams.ts","src/rollback/replay.ts","src/rollback/store.ts","src/status/machine-status.ts","src/status/types.ts","src/validate/machine-input.ts","src/validate/redact.ts","src/viewer/viewer.ts"]} -->
# src (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module group holds the per-machine lifecycle, its frozen state table, realm composition, rollback replay, status and input validation, log redaction, and the human viewer session.

## Interface

- `src/machine/states.ts` exports `MACHINE_STATES`, `MACHINE_TRANSITIONS`, `MachineState`, `MachineEdge`, `isTransitionAllowed(from, to)`, and `isOrphanSource(state)`.
- `src/machine/lifecycle.ts` exports `MachineLifecycle`, `ReapCallback`, `MachineLifecycleOptions`, `MachineSnapshot`, and re-exports the state-table names; instance methods are `current`, `snapshot()`, `start()`, `markReady()`, `expireStartIfTimedOut()`, `assertReady()`, `beginStop()`, `markStopped()`, `stop()`, and `reap()`.
- `src/realm/compose.ts` exports `RealmHandle`, `CreateRealmHandleOptions`, and `createRealmHandle(options)`, which returns `controller`, `dispatcher`, `ledger`, `locks`, `policyMode`, optional `budgets`/`dataplane`/`runtime`/`broker`/`egress`, and `close()`.
- `src/realm/heal-seams.ts` exports `sessionHealSeams({controller, stateDir, workspace})`, returning `preDiagnose` and `restartSession`.
- `src/rollback/replay.ts` exports `ROLLBACK_EXECUTE_MAX_STEPS`, `ReplayStep`, `BlockedStep`, `RollbackPlan`, `RollbackReceipt`, `PlanInput`, `ReplayDeps`, `ExecuteInput`, `planRollback(input)`, `assertRollbackAuditVerified(input)`, and `executeRollback(input)`.
- `src/rollback/store.ts` exports `ROLLBACK_FILE_MAX_BYTES`, `PreImageStatus`, `PreImageRecord`, `CaptureInput`, `capturePreImage(input, now?, maxBytesOverride?)`, `readPreImage(...)`, and `readPreImageBytes(...)`.
- `src/status/types.ts` exports `StatusMachineState` and `DualHostStatus`; `src/status/machine-status.ts` re-exports `DualHostStatus` and exports `dualHostStatus(realmActive, snapshot, hostId)`.
- `src/validate/machine-input.ts` exports `MachineInput` and `validateMachineInput(input, bounds?)`; `src/validate/redact.ts` exports `redactForLog(value)`.
- `src/viewer/viewer.ts` exports `ScreenshotState`, `ViewerSession`, `createViewerSession(credentialName, allowedNames, options?)`, `openSession(viewer, clockArg?)`, `lockSession(viewer, clockArg?)`, `unlockSession(viewer)`, and `status(viewer, realmActive?, snapshot?, hostId?)`.

## Contracts

- In `src/machine/states.ts`, `MACHINE_STATES` has seven frozen values and `MACHINE_TRANSITIONS` has ten frozen edges; there are no self-edges and no outgoing edges from `stopped` or `orphaned-reaped`. `isOrphanSource` is true only for `starting`, `ready`, `failed-to-start`, and `stopping`.
- In `src/machine/lifecycle.ts`, the constructor throws `SCHEMA_INVALID` for an empty `machineId`, non-object options, non-function `reap`, non-positive-integer `startWindowMs`, or non-function `now`. All public moves go through private `commit(to)`, which throws `POLICY_DENIED` and changes nothing when `isTransitionAllowed` is false.
- `startWindowExpired()` uses `now() - startedAt >= startWindowMs`; expiry commits `starting -> failed-to-start`, sets `failureCode` to `REALM_NOT_ACTIVE`, and makes `markReady()` and `assertReady()` throw `REALM_NOT_ACTIVE`. `assertReady()` returns only in `ready`.
- `markStopped()` throws `POLICY_DENIED` outside `stopping`, throws `REALM_STOPPING` when `now() - stoppingAt > TEARDOWN_TIMEOUT_MS`, calls `reapTree(machineId)` before committing `stopped`, and leaves state `stopping` if the callback throws. `reap()` throws `POLICY_DENIED` unless `isOrphanSource(state)`, then calls the callback before committing `orphaned-reaped`.
- `dualHostStatus` in `src/status/machine-status.ts` returns `machineState: "not-applicable"` when `realmActive` is false or `hostId` is `""` or `"unlabelled"`; otherwise it returns `snapshot?.state ?? "disabled"`.
- `validateMachineInput` in `src/validate/machine-input.ts` returns `{ok:false, code:"SCHEMA_INVALID"}` rather than throwing for non-plain objects, unknown keys, an image not matching the digest pattern or containing `desktop`, non-canonical-absolute or credential-denied `workspace`/`stateDir`, non-positive-integer `cpu`/`mem`, or values above supplied `maxCpu`/`maxMem`; success returns a frozen `MachineInput`.
- `redactForLog` in `src/validate/redact.ts` always returns one line with only `host=`, `kid=`, `sessionId=`, `tool=`, and `refusalClass=`, using `unknown` for missing or non-scalar values and flattening line breaks in strings.
- `planRollback` in `src/rollback/replay.ts` throws `SCHEMA_INVALID` for a bad `toSeq` and `ROLLBACK_REFUSED` for a broken chain, empty range, `toSeq >= headSeq`, zero executable steps with no blocker, or more than `ROLLBACK_EXECUTE_MAX_STEPS` steps; unrestorable records set `blockedAt` and later records go to `pending`. `executeRollback` re-derives the plan, throws `ROLLBACK_REFUSED` on digest mismatch, calls `assertRollbackAuditVerified` before mutating, and otherwise returns a receipt stopping at the first failed step.
- In `src/rollback/store.ts`, unsafe session or correlation ids throw `SCHEMA_INVALID`; `capturePreImage` is idempotent per correlation id, records `created`/`tooLarge`/`stored`, evicts oldest `stored` records over quota, and `readPreImageBytes` returns `null` unless the record status is `stored`.
- In `src/viewer/viewer.ts`, sessions are frozen and start `Locked`; invalid viewer, credential, status, clock, or screenshot shapes throw `SCHEMA_INVALID`. `lockSession` on `Locked` returns the same session, `unlockSession` throws `SCHEMA_INVALID` unless `Locked`, and `openSession` opens a timed lock only when the injected clock shows `lockTimeoutMs` elapsed.

## Connections

- `src/machine/lifecycle.ts` imports `makeRealmError` and `ErrorCode` from `src/core/errors.ts`, `TEARDOWN_TIMEOUT_MS` from `src/machine/bounds.ts`, and the table helpers from `src/machine/states.ts`; it has no other imports in the shown source.
- `src/status/machine-status.ts` and `src/status/types.ts` import `MachineSnapshot`/`MachineState` as types only. `src/viewer/viewer.ts` imports `makeRealmError` as a value and `DualHostStatus`, desktop screenshot types, and `MachineSnapshot` as types only; lock timestamps and the screenshot closure are kept in a module `WeakMap`.
- `src/realm/compose.ts` constructs one shared `LockTable` for both `LifecycleController` and `ToolDispatcher`, builds `CheckpointLedger`, optional budget/dataplane/runtime/broker pieces from policy and options, and its `close()` stops the relay and ledger, calls `controller.stop()`, then closes runtime, dataplane, and receipts.
- `src/realm/heal-seams.ts` depends on `workspaceBindingFinding` from `src/doctor/heal.ts` and on a controller slice with `snapshot()` and `start()`.
- `src/rollback/replay.ts` depends on checkpoint-chain, audit-chain, anchor, canonicalization, credential, lock, timeout, and pre-image store functions; restores go through `deps.dispatcherCall`, deletes through `deps.locks` and `unlinkSync`.
- `src/validate/machine-input.ts` uses `node:path` and `isCredentialDenied`; `src/validate/redact.ts` delegates first to `redactValue` from `src/audit/redact.ts`.

## Review notes

- Check any change to `src/machine/states.ts` against every `commit()` call in `src/machine/lifecycle.ts`, especially that `stopped` and `orphaned-reaped` remain reachable only after `reapTree` runs and that the four orphan sources stay aligned with `reap()`.
- Check boundary comparisons separately: start expiry uses `>=` in `startWindowExpired()`, while teardown uses `>` against `TEARDOWN_TIMEOUT_MS` in `markStopped()`.
- In `src/realm/compose.ts`, check that optional `RealmHandle` fields are present exactly when their constructing branch ran, that `locks` remains the single shared instance, and that `close()` ordering still stops the ledger before `controller.stop()` returns its snapshot.
- In `src/rollback/replay.ts`, check the digest input, verified-head filtering, `blockedAt`/`pending` construction, and that `assertRollbackAuditVerified` still runs before any restore or delete in `executeRollback`.
- In `src/validate/redact.ts`, check new aliases or skipped-key changes against credential-shaped fields under alternate spellings; in `src/viewer/viewer.ts`, check that no new field on `ViewerSession` exposes the contents held in the `WeakMap`.

<!-- openwiki:generated -->

## Files

- `src/machine/lifecycle.ts`
- `src/machine/states.ts`
- `src/realm/compose.ts`
- `src/realm/heal-seams.ts`
- `src/rollback/replay.ts`
- `src/rollback/store.ts`
- `src/status/machine-status.ts`
- `src/status/types.ts`
- `src/validate/machine-input.ts`
- `src/validate/redact.ts`
- `src/viewer/viewer.ts`
