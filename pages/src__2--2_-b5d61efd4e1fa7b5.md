<!-- openwiki:v1 {"module":"src (2/2)","sourcesHash":"ade36ad6c7250e5a81fb778e28f0b0ef8640f0fee62bb8c45a3a65a1d2bd9a97","sourceSha":"f07cdafbecc3bda9d24bcb5f818d2cdfc0a2e8c3","sources":["src/machine/lifecycle.ts","src/machine/states.ts","src/realm/compose.ts","src/realm/heal-seams.ts","src/rollback/replay.ts","src/rollback/store.ts","src/status/machine-status.ts","src/status/types.ts","src/validate/machine-input.ts","src/validate/redact.ts","src/viewer/viewer.ts"]} -->
# src (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src` provides per-machine lifecycle control, realm composition, checkpoint rollback, dual-host status reporting, machine-input validation and log redaction, and a pure viewer-session model.

### Interface

- `src/machine/states.ts` exports `MACHINE_STATES`, `MACHINE_TRANSITIONS`, `MachineState`, `MachineEdge`, `isTransitionAllowed(from, to)`, and `isOrphanSource(state)`.
- `src/machine/lifecycle.ts` exports `MachineLifecycle`, `ReapCallback`, `MachineLifecycleOptions`, and `MachineSnapshot`, and re-exports the state names above. Methods are `current`, `snapshot()`, `start()`, `markReady()`, `expireStartIfTimedOut()`, `assertReady()`, `beginStop()`, `markStopped()`, `stop()`, and `reap()`.
- `src/realm/compose.ts` exports `createRealmHandle(options)`, `RealmHandle`, and `CreateRealmHandleOptions`; the returned handle exposes `controller`, `dispatcher`, `ledger`, `locks`, `policyMode`, optional `budgets`, `dataplane`, `runtime`, `broker`, and `egress`, and `close()`.
- `src/realm/heal-seams.ts` exports `sessionHealSeams({controller, stateDir, workspace})`, returning `preDiagnose` and `restartSession` for `runHeal`.
- `src/rollback/store.ts` exports `capturePreImage`, `readPreImage`, `readPreImageBytes`, `ROLLBACK_FILE_MAX_BYTES`, `PreImageRecord`, `PreImageStatus`, and `CaptureInput`.
- `src/rollback/replay.ts` exports `planRollback`, `executeRollback`, `assertRollbackAuditVerified`, `ROLLBACK_EXECUTE_MAX_STEPS`, and the plan, step, blocked-step, receipt, input, and dependency types.
- `src/status/types.ts` exports `StatusMachineState` and `DualHostStatus`; `src/status/machine-status.ts` exports `dualHostStatus(realmActive, snapshot, hostId)` and re-exports `DualHostStatus`.
- `src/validate/machine-input.ts` exports `validateMachineInput(input, bounds?)` and `MachineInput`; `src/validate/redact.ts` exports `redactForLog(value)`.
- `src/viewer/viewer.ts` exports `createViewerSession`, `openSession`, `lockSession`, `unlockSession`, `status`, `ViewerSession`, and `ScreenshotState`.

### Contracts

- `src/machine/lifecycle.ts` starts in `disabled`; private `commit` checks `isTransitionAllowed` and throws `POLICY_DENIED` via `makeRealmError` without changing state on illegal edges. The constructor throws `SCHEMA_INVALID` for an empty or non-string machine id, non-object options, non-function `reap`, non-positive-integer `startWindowMs`, or a supplied non-function `now`.
- In `starting`, expiry at `now() - startedAt >= startWindowMs` commits `failed-to-start` and sets `failureCode` to `REALM_NOT_ACTIVE`. `markReady` then throws `REALM_NOT_ACTIVE`; `assertReady` does the same expiry commit and throws `REALM_NOT_ACTIVE` unless state is `ready`; `expireStartIfTimedOut` returns whether it committed that move.
- `markStopped` requires `stopping`, throws `REALM_STOPPING` when `now() - stoppingAt > TEARDOWN_TIMEOUT_MS`, otherwise runs `reapTree(machineId)` before committing `stopped`; a callback throw leaves state unchanged. `stop` is `beginStop` followed by `markStopped`. `reap` requires `isOrphanSource`, runs the callback, then commits `orphaned-reaped`.
- `src/machine/states.ts` freezes the seven-state list and each of its ten edges; `stopped` and `orphaned-reaped` have no outgoing edges, and self-transitions are absent.
- `src/rollback/replay.ts` validates `toSeq`, refuses broken chains, empty ranges, and plans over 100 steps with `ROLLBACK_REFUSED` or `SCHEMA_INVALID` as coded in the source; execution re-derives the plan, compares its SHA-256 digest, calls `assertRollbackAuditVerified`, stops at the first failed or unrestorable step, and returns a receipt rather than throwing for a blocked step.
- `src/rollback/store.ts` keeps the first capture for a correlation id, records `created`, `tooLarge`, `stored`, or `evicted` status, evicts oldest stored bytes first over quota, writes through temporary files with rename, and returns `null` from `readPreImageBytes` unless the record status is `stored`.
- `src/validate/machine-input.ts` returns `{ok: false, code: "SCHEMA_INVALID"}` instead of throwing for non-object input, unknown keys, an image not matching the digest pattern or containing `desktop`, non-canonical or credential-denied `workspace` or `stateDir`, non-positive-integer `cpu` or `mem`, or values above supplied bounds; success returns a frozen `MachineInput`.
- `src/validate/redact.ts` first calls `redactValue`, optionally parses a JSON-looking string, then breadth-first collects only `host`, `kid`, `sessionId`, `tool`, and `refusalClass`, skipping named credential or payload subtrees, flattening line breaks, and using `unknown` for missing or non-scalar values.
- `src/status/machine-status.ts` returns `not-applicable` when inactive or when `hostId` is `""` or `"unlabelled"`; otherwise it returns the snapshot state or `disabled` when the snapshot is null or undefined.
- `src/viewer/viewer.ts` freezes sessions and statuses, starts sessions `Locked`, validates viewer and status shapes with `SCHEMA_INVALID`, stores lock time and screenshot closure in a `WeakMap`, makes `lockSession` idempotent while locked, makes `unlockSession` throw unless locked, and opens a timed lock only when the injected clock reaches `lockTimeoutMs`.

### Connections

- `src/machine/lifecycle.ts` depends on `src/core/errors.ts` for `makeRealmError` and `ErrorCode`, on `src/machine/bounds.ts` for `TEARDOWN_TIMEOUT_MS`, and on `src/machine/states.ts`; it performs no I/O shown in the source and uses an injected `now` defaulting to `Date.now`.
- `src/realm/compose.ts` wires `LifecycleController` and `ToolDispatcher` over one `LockTable`, plus `SessionStore`, `CheckpointLedger`, budget, dataplane, broker, egress, heal, and runtime adapters supplied or constructed from its options.
- `src/rollback/replay.ts` depends on checkpoint-chain, anchor, audit-chain, canonicalization, credential, file-digest, lock, timeout, and pre-image store modules; restores go through `ReplayDeps.dispatcherCall`, while deletes use `ReplayDeps.locks`, `mutationGate`, and `audit`.
- `src/status/types.ts` and `src/status/machine-status.ts` import machine types only; `src/viewer/viewer.ts` imports `DualHostStatus`, desktop screenshot types, and `MachineSnapshot` as types, plus `makeRealmError` as a value.
- `src/validate/machine-input.ts` uses `node:path` and `isCredentialDenied` from `src/fs/credentials.ts`; `src/validate/redact.ts` uses `redactValue` from `src/audit/redact.ts`.

### Review notes

- Check any state-table change against every `MachineLifecycle` method, especially expiry, teardown timeout ordering, callback-before-commit ordering, and terminal-state behaviour.
- Check error-code changes in lifecycle, rollback, validation, and viewer paths against callers expecting `SCHEMA_INVALID`, `POLICY_DENIED`, `REALM_NOT_ACTIVE`, `REALM_STOPPING`, or `ROLLBACK_REFUSED`.
- In `src/realm/compose.ts`, preserve the single shared `LockTable` between controller and dispatcher and review optional-field spreading, because absent options change which handle fields exist.
- In rollback changes, re-check digest stability, the 100-step cap, pre-image status handling, audit and anchor verification before mutation, and receipt fields on partial completion.
- In redaction and validation changes, test hostile keys, nested aliases, skipped subtrees, credential-like paths, non-canonical paths, and bounds edges; do not widen accepted keys or log fields casually.
- In status and viewer changes, preserve the distinction between `disabled` and `not-applicable`, the type-only imports, frozen outputs, credential-name-only exposure, and injected-clock lock expiry.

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
