<!-- openwiki:v1 {"module":"src/daemon (2/5)","sourcesHash":"d565be6fb2a2e7a5aa805e824e43e481b3f48427a77e9266da9ecd732f5d6670","sourceSha":"a593606b9042069503935172af870575ec152027","sources":["src/daemon/client.ts","src/daemon/confinement-proof.ts","src/daemon/confinement.ts","src/daemon/control-fence.ts","src/daemon/crew-host.ts","src/daemon/daemon.ts","src/daemon/desktop-attach-control.ts","src/daemon/diagnose.ts","src/daemon/egress-phase.ts","src/daemon/ensure.ts"]} -->
# src/daemon (2/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the daemon's control-socket server, its typed client, and daemon-side helpers for admission, confinement, crews, egress, diagnostics, and startup.

## Interface

- `src/daemon/client.ts` exports `DaemonClient`, `DaemonStatus`, `ConnectDaemonOptions`, `selectionOf`, `sendDown`, `attachCapability`, and `connectDaemon`. `connectDaemon` returns the client; `daemonAnswers` in `src/daemon/ensure.ts` calls only its `status` and `close`.
- `src/daemon/daemon.ts` exports `StartDaemonOptions`, `StartedDaemon`, `buildDaemonHandle`, and `startDaemon`. Its dispatch calls `runCrewRequest`, `runConfinementProof`, `desktopAttachReply`, `runEgressPhase`, and the admission, lease, break-glass, rollback, budget, and clean-room handlers wired inside `startDaemon`.
- `src/daemon/confinement-proof.ts` exports `sandboxEvidenceOver`, `buildConfinementProof`, and `runConfinementProof`; `src/daemon/confinement.ts` exports `refuseWhenConfined`.
- `src/daemon/control-fence.ts` exports `GuardedControlMethod`, `ControlAdmissionDeps`, `ControlAdmission`, and `createControlAdmission`, used by `src/daemon/daemon.ts` for `egress-phase`, `snapshot-boundary`, and `verify-clean`.
- `src/daemon/crew-host.ts` exports `CrewControlResult`, `runCrewRequest`, `DaemonCrewsDeps`, and `createDaemonCrews`; `src/daemon/desktop-attach-control.ts` exports `desktopAttachReply`; `src/daemon/egress-phase.ts` exports `runEgressPhase` and `egressStatusFragment`.
- `src/daemon/diagnose.ts` exports `startDiagnose` and `formatDiagnoseLine`; `src/daemon/ensure.ts` exports `ensureDaemon`, `daemonAnswers`, `reportingStartFailure`, `daemonStartFailureSince`, log-path helpers, and `FAILURE_EVENT`.

## Contracts

- In `src/daemon/client.ts`, `selectionOf` realpaths the root and throws `POLICY_DENIED` on failure. `connectDaemon` validates the selection before any request, increments request ids, throws `REALM_NOT_ACTIVE` after `close()`, rethrows channel `RealmError`s, maps other send failures to `SCHEMA_INVALID`, and validates every result shape before returning it. `up` also requires the reply `sessionId` to equal the selected session id. Error `detail` must pass `isControlErrorDetail`, otherwise `SCHEMA_INVALID`.
- Capability attach in `src/daemon/client.ts` accepts only `off`, `enforce` with a bounded token and safe-integer `expiresAt`, or `enforce` with a bounded challenge; other shapes throw `SCHEMA_INVALID`. A first-request `SCHEMA_INVALID` from `ask` is returned as `undefined`; a second challenge, or a challenge without an identity, throws `SCHEMA_INVALID`.
- `src/daemon/confinement.ts` throws `DAEMON_CONFINED` only when the `Seccomp:` value parses to a non-zero safe integer; a throwing reader or missing/malformed field returns without throwing.
- `src/daemon/control-fence.ts` returns immediately for `egress-phase` without a string `phase`. When a token is present and a gate exists, a failed check throws `POLICY_DENIED`. It then calls `leases.guard`, checks a binding receipt for `egress-phase` when configured, writes an audit line, and throws `POLICY_DENIED` when the receipt digest is `undefined`.
- `src/daemon/crew-host.ts` accepts only exact key sets per operation and throws `SCHEMA_INVALID` otherwise. `admitAll` releases reservations it made in a `finally` block; `holdingAll` deduplicates and sorts session ids before nesting locks.
- `src/daemon/confinement-proof.ts` returns `unproven` sandbox evidence for missing records, missing container ids, non-active sessions, absent sessions, and caught errors; `verified` or `failed` follows the injected verdict. An unreadable base policy yields `unavailable` comparison; a non-absolute overlay path or unreadable/malformed overlay yields a `fault` comparison carrying `codeOf(error)`.
- `src/daemon/daemon.ts` throws `LOCK_CONFLICT` when the socket probe is `alive`, `timeout`, or `unknown`, and removes the socket file only otherwise. Concurrent methods are limited by a global in-flight set; other methods wait for all global pending dispatches before running.
- `src/daemon/diagnose.ts` returns `SCHEMA_INVALID` with no path for empty or relative roots, `POLICY_DENIED` with `missingPath` and remedy otherwise when the path is not an existing directory, distinguishing `absent`, `not-directory`, and `unreadable` by stat outcome and error code.
- `src/daemon/ensure.ts` throws `SCHEMA_INVALID` for non-finite or invalid bounds, spawns at most once and only on `absent`, and on expiry throws `DAEMON_START_TIMEOUT` with the last probe code as cause. `daemonStartFailureSince` ignores incomplete trailing lines, non-JSON lines, and `LOCK_CONFLICT` failure lines.

## Connections

- `src/daemon/client.ts` depends on `./channel.js` for `sendRequest`, timeouts, and selection encoding, plus core error/state/status modules, session paths, lease reply validation, metrics, and rollback types.
- `src/daemon/daemon.ts` depends on `node:net`, session registry and startup modules in `src/daemon/`, `createRealmHandle` from `src/realm/compose.js`, runtime/libpod seams, audit, capability gate, lease service, event fabric, health and budget wiring, and warm-pool, break-glass, and clean-room hosts.
- Other files depend on core contract, policy, confinement, lease, crew, and audit modules, and on injected stores, libpod clients, verdicts, clocks, loggers, and gates rather than constructing them internally, except `src/daemon/daemon.ts` and `src/daemon/crew-host.ts`, which compose services.

## Review notes

- Check any new control method against the client validator, `parseControlSelection` usage, concurrent-versus-barrier classification in `src/daemon/daemon.ts`, and reply-shape validation in `src/daemon/client.ts`.
- Check changes to token, fence, or receipt handling in both `src/daemon/client.ts` and `src/daemon/control-fence.ts` for consistent error codes and for audit writes on refusal paths.
- Check selection handling so workspace root, session id, and pinned root stay derived from the same canonical path in `src/daemon/client.ts`, `src/daemon/crew-host.ts`, and `src/daemon/daemon.ts`.
- Check timeout, lock-wait, and reply-allowance changes together in `src/daemon/daemon.ts` and `src/daemon/ensure.ts`; startup changes must preserve probe, reap, gate, and hydration ordering visible in `startDaemon`.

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
