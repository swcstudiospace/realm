<!-- openwiki:v1 {"module":"src/daemon (2/4)","sourcesHash":"3c5b83da274ca9e8943ebc15147e59e34d935212d1ada253caca3aa60b7b5815","sourceSha":"58247bcf2a2bcfb4386a1b17a9251a3778df4522","sources":["src/daemon/client.ts","src/daemon/confinement-proof.ts","src/daemon/confinement.ts","src/daemon/control-fence.ts","src/daemon/crew-host.ts","src/daemon/daemon.ts","src/daemon/desktop-attach-control.ts","src/daemon/diagnose.ts","src/daemon/egress-phase.ts","src/daemon/ensure.ts"]} -->
# src/daemon (2/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the daemon process, its control-socket dispatch, and the typed client and startup helpers hosts use to reach it.

## Interface

- `src/daemon/client.ts` exports `DaemonStatus`, `DaemonClient`, `ConnectDaemonOptions`, `selectionOf`, `sendDown`, and `connectDaemon`; `src/daemon/ensure.ts` consumes a `DaemonClient`-shaped `connect` via `daemonAnswers`. `connectDaemon` returns `status`, `up`, `call`, `rollbackPlan`, `rollbackExecute`, `metrics`, optional `lease`, and `close`.
- `src/daemon/daemon.ts` exports `StartDaemonOptions`, `StartedDaemon`, `buildDaemonHandle`, and `startDaemon`. Its internal dispatch calls `runEgressPhase` and `egressStatusFragment` from `src/daemon/egress-phase.ts`, `runConfinementProof` from `src/daemon/confinement-proof.ts`, `desktopAttachReply` from `src/daemon/desktop-attach-control.ts`, `runCrewRequest` and `createDaemonCrews` from `src/daemon/crew-host.ts`, and `createControlAdmission` from `src/daemon/control-fence.ts`.
- `src/daemon/confinement.ts` exports `refuseWhenConfined`; `src/daemon/confinement-proof.ts` exports `sandboxEvidenceOver`, `buildConfinementProof`, and `runConfinementProof` plus their dependency types; `src/daemon/diagnose.ts` exports `startDiagnose` and `formatDiagnoseLine`; `src/daemon/ensure.ts` exports `ensureDaemon`, `daemonAnswers`, `reportingStartFailure`, `daemonStartFailureSince`, and log-path helpers.

## Contracts

- In `src/daemon/client.ts`, a closed client throws `REALM_NOT_ACTIVE`; reply shapes failing local validators throw `SCHEMA_INVALID`; daemon error replies are rethrown as `RealmError` with catalogue code, optional `causeCode`, and enumerable `detail` only when `isControlErrorDetail` passes. `up` also requires the returned `sessionId` to equal the constructed selection. `selectionOf` maps an unresolvable root to `POLICY_DENIED`.
- Capability attach in `src/daemon/client.ts` accepts only `off`, a bounded token with safe-integer `expiresAt`, or a bounded challenge; a second challenge or a challenge without identity throws `SCHEMA_INVALID`, and a `SCHEMA_INVALID` from the attach request is cached as mode-off for `MODE_OFF_MEMORY_MS`.
- `src/daemon/confinement.ts` throws `DAEMON_CONFINED` only when the parsed `Seccomp:` value is a non-negative safe integer other than `0`; read errors, absence, or malformed values return without throwing.
- `src/daemon/control-fence.ts` admits a phaseless `egress-phase` immediately; otherwise a failing gate check throws `POLICY_DENIED`, lease guard errors propagate, and a missing or rejected binding receipt writes a `POLICY_DENIED` audit entry before throwing `POLICY_DENIED`.
- `src/daemon/crew-host.ts` rejects non-exact key sets and invalid roles, ids, or tokens with `SCHEMA_INVALID`. `src/daemon/daemon.ts` refuses a live, timed-out, or unknown socket probe with `LOCK_CONFLICT`, bounds concurrent methods across connections with `MAX_IN_FLIGHT_FRAMES`, and treats non-concurrent methods as ordering barriers.
- `src/daemon/diagnose.ts` returns `SCHEMA_INVALID` for empty or relative roots and `POLICY_DENIED` for non-directories; `src/daemon/ensure.ts` spawns at most once and only on `absent`, then throws `DAEMON_START_TIMEOUT` carrying the last probe code.

## Connections

- `src/daemon/client.ts` depends on `./channel.js` for `sendRequest`, timeouts, and selection encoding, plus core errors, states, status, session paths, ids, and metrics validators. `src/daemon/daemon.ts` composes realm handles, session registry and locks, admission, leases, capability gate, break-glass, warm pool, health and budget monitors, events, metrics, and startup maintenance. `src/daemon/confinement-proof.ts` reads policy and overlay files and delegates issuance to `../core/confinement-proof.js`; `src/daemon/crew-host.ts` binds `../session/crew.js` to the registry, ledger, and workspace binding.

## Review notes

- Check validator changes in `src/daemon/client.ts` against every reply shape, including `KNOWN_STATES`, `KNOWN_LABELS`, `KNOWN_CODES`, digest patterns, and the compile-time `POLICY_MODE_FLAGS` record. Verify the capability token remains only in the `connectDaemon` closure and is omitted when `host` is undefined. Review lock ordering, reservation release, hydration gating, and shutdown draining in `src/daemon/daemon.ts`, exact-key parsing in `src/daemon/crew-host.ts`, and fail-closed audit and fence ordering in `src/daemon/control-fence.ts` when any of them change.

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
