<!-- openwiki:v1 {"module":"src/daemon (2/5)","sourcesHash":"5cacb39c3a268d497f6ab7cb95e932c6d4c250e1f890575757796336c3526aa9","sourceSha":"570e930baf268ec118ae669e0c5dd266141f9aec","sources":["src/daemon/client.ts","src/daemon/confinement-proof.ts","src/daemon/confinement.ts","src/daemon/control-fence.ts","src/daemon/crew-host.ts","src/daemon/daemon.ts","src/daemon/desktop-attach-control.ts","src/daemon/diagnose.ts","src/daemon/egress-phase.ts","src/daemon/ensure.ts"]} -->
# src/daemon (2/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the daemon control client and the daemon-side handling for confinement, egress, crew, lease-fenced control, diagnostics, and startup.

## Interface

- `src/daemon/client.ts` exports `DaemonStatus`, `DaemonClient`, `ConnectDaemonOptions`, `selectionOf`, `sendDown`, `attachCapability`, and `connectDaemon`; `connectDaemon` returns `status`, `up`, `call`, optional `lease`, `metrics`, `rollbackPlan`, `rollbackExecute`, and `close` backed by `sendRequest` from `src/daemon/channel.ts`.
- `src/daemon/daemon.ts` exports `StartDaemonOptions`, `StartedDaemon`, `buildDaemonHandle`, and `startDaemon`; its dispatch calls handlers from the other files for `crew`, `confinement-proof`, `desktop-attach`, and `egress-phase`, and calls `createControlAdmission` for `egress-phase`, `snapshot-boundary`, and `verify-clean`.
- `src/daemon/confinement-proof.ts` exports `sandboxEvidenceOver`, `buildConfinementProof`, and `runConfinementProof`; `src/daemon/confinement.ts` exports `refuseWhenConfined`.
- `src/daemon/control-fence.ts` exports `GuardedControlMethod`, `ControlAdmissionDeps`, `ControlAdmission`, and `createControlAdmission`; `src/daemon/crew-host.ts` exports `CrewControlResult`, `runCrewRequest`, `DaemonCrewsDeps`, and `createDaemonCrews`.
- `src/daemon/desktop-attach-control.ts` exports `desktopAttachReply`; `src/daemon/egress-phase.ts` exports `runEgressPhase` and `egressStatusFragment`; `src/daemon/diagnose.ts` exports `startDiagnose` and `formatDiagnoseLine`; `src/daemon/ensure.ts` exports `ensureDaemon`, `daemonAnswers`, `reportingStartFailure`, `daemonStartFailureSince`, and log-path helpers, with `daemonAnswers` consuming a factory returning `Pick<​DaemonClient, "status" | "close">`.

## Contracts

- In `src/daemon/client.ts`, `selectionOf` throws `POLICY_DENIED` when `realpathSync` fails; each client method validates the reply shape and throws `SCHEMA_INVALID` on mismatch, `up` also requires the returned `sessionId` to equal the selected one, and after `close()` the internal `request` throws `REALM_NOT_ACTIVE`. `attachCapability` maps a first-request `SCHEMA_INVALID` `RealmError` to `undefined`, throws `SCHEMA_INVALID` for a second challenge or a challenge without identity, and returns `undefined` for mode `off`.
- In `src/daemon/confinement.ts`, `refuseWhenConfined` throws `DAEMON_CONFINED` only when the parsed `Seccomp:` value is a non-negative safe integer other than `0`; a throwing reader or missing/malformed field returns without throwing.
- In `src/daemon/confinement-proof.ts`, an unloadable base policy yields comparison `unavailable`, a non-absolute or unreadable/malformed overlay yields `fault` with `codeOf(error)`, and `sandboxEvidenceOver` returns `unproven` for missing record/container or any thrown error, `failed` with the verdict property, or `verified`.
- In `src/daemon/control-fence.ts`, `admit` returns immediately for `egress-phase` without a string `phase`; when a token is present and a gate exists it throws `POLICY_DENIED` on a failed check, then calls `leases.guard`, then for `egress-phase` with a `bindingReceipt` checker writes a `POLICY_DENIED` audit entry and throws `POLICY_DENIED` when the digest is `undefined`, otherwise writes an `ok` audit entry.
- In `src/daemon/crew-host.ts`, `parseCrewRequest` accepts only exact key sets per op and throws `SCHEMA_INVALID` otherwise; `admitAll` releases in `finally` exactly the session ids it reserved that were not already committed; `holdingAll` deduplicates and sorts ids before nested `withSessionLock` calls with `SESSION_LOCK_WAIT_MS`.
- In `src/daemon/daemon.ts`, socket probe results `alive`, `timeout`, and `unknown` throw `LOCK_CONFLICT` (with cause `DAEMON_START_TIMEOUT` for `timeout`) before socket removal; `dispatchRequest` runs `parseControlSelection` before `dispatch` and converts thrown errors to `refusalReply`; methods outside `CONCURRENT_METHODS` wait for all `globalPending` dispatches, and concurrent dispatches are capped by `MAX_IN_FLIGHT_FRAMES` of 64.
- In `src/daemon/diagnose.ts`, empty or non-absolute input returns `SCHEMA_INVALID` with no path, an existing directory returns `workspaceRootExists: true` with code `SCHEMA_INVALID`, and a missing, non-directory, or unreadable path returns `POLICY_DENIED` with `missingPath`, `missingKind`, and the fixed remedy; `formatDiagnoseLine` returns `null` when the root exists or fields are absent.
- In `src/daemon/ensure.ts`, non-finite or invalid `timeoutMs`/`pollMs` throws `SCHEMA_INVALID`, `spawnDaemon` runs at most once and only after an `absent` probe, expiry throws `DAEMON_START_TIMEOUT` with the last probe code as cause, and `daemonStartFailureSince` ignores trailing incomplete lines, counts non-JSON lines as skipped, and ignores `LOCK_CONFLICT` failure lines.

## Connections

- `src/daemon/client.ts` depends on `src/daemon/channel.ts`, `src/core/errors.ts`, `src/core/states.ts`, `src/core/status.ts`, `src/observe/ids.ts`, `src/observe/metrics.ts`, and `src/session/paths.ts`.
- `src/daemon/daemon.ts` depends on `src/daemon/channel.ts`, `src/daemon/sessions.ts`, `src/daemon/startup.ts`, `src/daemon/admission.ts`, `src/realm/compose.ts`, `src/session/store.ts`, `src/runtime/egress-contract.ts`, and the sibling wiring modules for health, budgets, break-glass, leases, crews, warm pool, and clean room.
- `src/daemon/confinement-proof.ts` depends on `src/core/confinement-proof.ts`, `src/core/confinement-derive.ts`, `src/core/confinement-graph.ts`, `src/core/policy.ts`, and `src/core/break-glass.ts`; `src/daemon/crew-host.ts` depends on `src/session/crew.ts`, `src/session/crew-store.ts`, `src/fs/root.ts`, and `src/daemon/sessions.ts`; `src/daemon/control-fence.ts` depends on `src/audit/log.ts`, `src/capability/gate.ts`, and `src/daemon/lease-service.ts`.

## Review notes

- When adding a `PolicyMode`, state, status label, or error code, check the closed validators in `src/daemon/client.ts` (`POLICY_MODE_FLAGS`, `KNOWN_STATES`, `KNOWN_LABELS`, `KNOWN_CODES`) and the reply-shape checks for each method.
- When changing selection handling, check that `connectDaemon` still validates `up` and `status` selections at construction, copies params via `selectionParams`, and that `up` still compares the returned `sessionId` against the selected one.
- When changing guarded methods, check the ordering in `createControlAdmission`: read-only `egress-phase` bypass, token check, `leases.guard`, binding-receipt check, then audit write; also check `standInTool` still maps each method to its equivalent tool object.
- When changing daemon concurrency, check `CONCURRENT_METHODS`, `MAX_IN_FLIGHT_FRAMES`, the barrier path that awaits `globalPending`, and the `stopAfterReply` handling after a non-concurrent `down`.
- When changing crew parsing or admission, check exact-key enforcement in `parseCrewRequest` and that `admitAll` still releases its own reservations on the refusal path.

<!-- openwiki:generated -->

## Files

- `src/daemon/client.ts`
- `src/daemon/confinement-proof.ts`
- `src/daemon/confinement.ts`
- `src/daemon/control-fence.ts`
- `src/daemon/crew-host.ts`
- `src/daemon/daemon.ts`
- `src/daemon/desktop-attach-control.ts`
- `src/daemon/diagnose.ts`
- `src/daemon/egress-phase.ts`
- `src/daemon/ensure.ts`
