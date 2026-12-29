<!-- openwiki:v1 {"module":"src/daemon (2/5)","sourcesHash":"5639dff4538dc5edfe1f0e9843743dbd334b09096b262cf8f55b1875993e0c86","sourceSha":"f07cdafbecc3bda9d24bcb5f818d2cdfc0a2e8c3","sources":["src/daemon/client.ts","src/daemon/confinement-proof.ts","src/daemon/confinement.ts","src/daemon/control-fence.ts","src/daemon/crew-host.ts","src/daemon/daemon.ts","src/daemon/dataplane-audit.ts","src/daemon/dataplane-budgets.ts","src/daemon/dataplane-control.ts"]} -->
# src/daemon (2/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the daemon process, its typed control client, and daemon-side services for confinement, leases, crews, and the optional dataplane.

## Interface

- `src/daemon/client.ts` exports `DaemonClient`, `DaemonStatus`, `ConnectDaemonOptions`, `connectDaemon`, `selectionOf`, `sendDown`, and `attachCapability`. `connectDaemon` returns `status`, `up`, `call`, optional `lease`, `rollbackPlan`, `rollbackExecute`, `metrics`, and `close` methods; `daemon.ts` dispatch provides the corresponding server behaviour.
- `src/daemon/daemon.ts` exports `StartDaemonOptions`, `StartedDaemon`, `buildDaemonHandle`, and `startDaemon`. `StartedDaemon` exposes `socketPath`, `done`, `stop`, `session`, `committedCount`, and `isCommitted`.
- `src/daemon/confinement.ts` exports `refuseWhenConfined`. `src/daemon/confinement-proof.ts` exports `sandboxEvidenceOver`, `buildConfinementProof`, and `runConfinementProof`; the last is called by the `confinement-proof` dispatch in `src/daemon/daemon.ts`.
- `src/daemon/control-fence.ts` exports `GuardedControlMethod`, `ControlAdmissionDeps`, `ControlAdmission`, and `createControlAdmission`; `src/daemon/daemon.ts` calls `admit` for `verify-clean`, `snapshot-boundary`, `dataplane`, and `egress-phase`.
- `src/daemon/crew-host.ts` exports `CrewControlResult`, `DaemonCrewsDeps`, `runCrewRequest`, and `createDaemonCrews`, used by the `crew` dispatch.
- `src/daemon/dataplane-audit.ts` exports `createAuditRepairer` with `detect` and `advanceFenced`; `src/daemon/dataplane-budgets.ts` exports `createBudgetExtensions` with `declareCapacity` and `tick`; `src/daemon/dataplane-control.ts` exports `runDataplaneControl`, called by the `dataplane` dispatch.

## Contracts

- `connectDaemon` validates the selection through `parseControlSelection`, copies its parameters, and sends each request through `sendRequest` with `CONTROL_TIMEOUT_MS[method]`. Replies failing local validators throw `SCHEMA_INVALID`; daemon error replies are rethrown as `RealmError` with catalogue code, optional `causeCode`, and validated `detail`. After `close()`, requests throw `REALM_NOT_ACTIVE`.
- `selectionOf` realpaths the workspace root, maps it through `sessionIdOfWorkspace`, and converts realpath failure to `POLICY_DENIED`. `up` additionally requires the reply `sessionId` to equal the selected session id.
- Capability handling in `src/daemon/client.ts` keeps the token only in the `connectDaemon` closure, renews within `RENEW_MARGIN_MS` of expiry, remembers `off` for `MODE_OFF_MEMORY_MS`, and shares one pending attach between concurrent callers. `attachCapability` treats a first-request `SCHEMA_INVALID` as `off`; malformed attach replies, a second challenge, or a challenge without identity throw `SCHEMA_INVALID`.
- `startDaemon` refuses a live, timed-out, or unknown socket probe with `LOCK_CONFLICT`, removes only a proven stale socket, and opens its serving gate through `runStartupMaintenance`. Sessions in `pendingHydration` refuse with `REALM_NOT_ACTIVE`. Concurrent methods are limited to 64 global in-flight frames; other methods wait for all pending dispatches. `stop` and the final `down` stop sessions, close monitors and services, remove the socket file, and settle `done`.
- `refuseWhenConfined` throws `DAEMON_CONFINED` only when the parsed `Seccomp:` value is a non-negative integer other than `0`; unreadable input or a missing or malformed field returns without throwing.
- `createControlAdmission.admit` returns immediately for an `egress-phase` read without a string `phase`; otherwise it checks any presented token through the gate, applies `leases.guard`, checks the binding receipt for phase switches when configured, and writes a `control.<​method>` audit entry.
- `parseCrewRequest` in `src/daemon/crew-host.ts` requires exact key sets per operation and throws `SCHEMA_INVALID` otherwise. `policyEvidenceOf`, `sandboxEvidenceOver`, and `buildConfinementProof` encode unavailable, unreadable, inactive, and absent-session evidence as `unavailable`, `fault`, or `unproven` variants rather than throwing for those cases.

## Connections

- `src/daemon/client.ts` depends on `./channel.js` for transport, timeouts, and selection encoding; on `../core/errors.js`, `../core/states.js`, and `../core/status.js` for validation; and on `../session/paths.js`, `../observe/metrics.js`, `../observe/ids.js`, and `./lease-reply.js`.
- `src/daemon/daemon.ts` uses Node `net` and `perf_hooks`, the channel helpers in `./channel.js`, session state in `./sessions.js`, startup maintenance in `./startup.js`, and handlers from `./boundary.js`, `./egress-phase.js`, `./rollback-methods.js`, `./clean-room-host.js`, `./break-glass-control.js`, and related daemon modules. It composes realm handles through `../realm/compose.js`.
- `src/daemon/confinement-proof.ts` reads policy and overlay files, derives comparisons through `../core/confinement-derive.js`, and issues proofs through `../core/confinement-proof.js`. `src/daemon/crew-host.ts` binds `../session/crew.js` to policy binding, the admission ledger, and session locks. The dataplane modules depend on `../knowledge/dataplane-client.js`, `../audit/*`, `../budgets/gate.js`, and the session runtime.

## Review notes

- Check that any new control method is added consistently to the client validator, `CONTROL_TIMEOUT_MS`, `parseControlSelection`, dispatch in `src/daemon/daemon.ts`, and the concurrent-versus-barrier classification.
- Check that reply validators in `src/daemon/client.ts` reject new or changed fields deliberately, especially `DaemonStatus.sessionId`, rollback digest formats, and `ToolOutcome` codes against `ERROR_CODES`.
- Check token, fence, and audit behaviour together: closure-only token storage in `src/daemon/client.ts`, stand-in tool mapping and audit writes in `src/daemon/control-fence.ts`, and gate-before-dispatch ordering for `tool` in `src/daemon/daemon.ts`.
- Check lock and lifecycle changes for sorted session-lock acquisition in `src/daemon/crew-host.ts`, admission release on failed `up` paths, `pendingHydration` handling, and socket completion handling in `serveOne`.
- Check evidence degradation in `src/daemon/confinement-proof.ts` and `src/daemon/dataplane-audit.ts`: unreadable files, absent containers, and substrate failures must produce the coded `unproven`, `fault`, or fenced outcomes shown in the code.

<!-- openwiki:generated -->

## Files

- `src/daemon/client.ts`
- `src/daemon/confinement-proof.ts`
- `src/daemon/confinement.ts`
- `src/daemon/control-fence.ts`
- `src/daemon/crew-host.ts`
- `src/daemon/daemon.ts`
- `src/daemon/dataplane-audit.ts`
- `src/daemon/dataplane-budgets.ts`
- `src/daemon/dataplane-control.ts`
