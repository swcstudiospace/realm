<!-- openwiki:v1 {"module":"src/daemon (2/5)","sourcesHash":"92d838bc0ece1a20832038d646c1306e7079ae3229a5fc7695ba6f9f0b0740d7","sourceSha":"4548e97512c28b602bb631fa32869ff9ffa25585","sources":["src/daemon/client.ts","src/daemon/confinement-proof.ts","src/daemon/confinement.ts","src/daemon/control-fence.ts","src/daemon/crew-host.ts","src/daemon/daemon.ts","src/daemon/desktop-attach-control.ts","src/daemon/diagnose.ts","src/daemon/egress-phase.ts","src/daemon/ensure.ts"]} -->
# src/daemon (2/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the daemon control client, the daemon server and its dispatch, and helpers for confinement, egress, crew, desktop attach, diagnosis, and daemon startup.

## Interface

- `src/daemon/client.ts` exports `DaemonStatus`, `DaemonClient`, `ConnectDaemonOptions`, `selectionOf`, `sendDown`, and `connectDaemon`. `connectDaemon` returns `status`, `up`, `call`, optional `lease`, `metrics`, `rollbackPlan`, `rollbackExecute`, and `close` methods.
- `src/daemon/daemon.ts` exports `StartDaemonOptions`, `StartedDaemon`, `buildDaemonHandle`, and `startDaemon`. Within the provided sources, it calls `sandboxEvidenceOver`, `runConfinementProof`, `createControlAdmission`, `createDaemonCrews`, `runCrewRequest`, `desktopAttachReply`, `runEgressPhase`, and `egressStatusFragment`.
- `src/daemon/confinement-proof.ts` exports `SandboxEvidenceDeps`, `ProofSession`, `ConfinementProofDeps`, `sandboxEvidenceOver`, `buildConfinementProof`, and `runConfinementProof`.
- `src/daemon/confinement.ts` exports `refuseWhenConfined`. `src/daemon/control-fence.ts` exports `GuardedControlMethod`, `ControlAdmissionDeps`, `ControlAdmission`, and `createControlAdmission`.
- `src/daemon/crew-host.ts` exports `CrewControlResult`, `DaemonCrewsDeps`, `runCrewRequest`, and `createDaemonCrews`.
- `src/daemon/desktop-attach-control.ts` exports `DesktopAttachReplyInput` and `desktopAttachReply`. `src/daemon/egress-phase.ts` exports `runEgressPhase` and `egressStatusFragment`.
- `src/daemon/diagnose.ts` exports `DiagnoseCode`, `DiagnoseMissingKind`, `DiagnoseResponse`, `startDiagnose`, and `formatDiagnoseLine`. `src/daemon/ensure.ts` exports `DaemonPresence`, `EnsureDaemonOptions`, `ensureDaemon`, `daemonLogPath`, `requestLogPath`, `daemonLogSize`, `FAILURE_EVENT`, `StartFailureScan`, `daemonStartFailureSince`, `daemonAnswers`, and `reportingStartFailure`.

## Contracts

- `selectionOf` in `src/daemon/client.ts` throws `POLICY_DENIED` when `realpathSync` fails. `connectDaemon` validates the selection before creating request methods, copies its params, increments request ids per request, and throws `REALM_NOT_ACTIVE` after `close()`. Validated replies failing local shape checks throw `SCHEMA_INVALID`; daemon error replies are rethrown as `RealmError` with catalogue `code` and optional `causeCode`, plus enumerable `detail` only when `isControlErrorDetail` accepts it.
- `attachReplyOf` accepts only `off`, token-with-safe-integer-expiry, or bounded challenge shapes; other shapes throw `SCHEMA_INVALID`. A returned token is stored only in the `held` closure variable in `connectDaemon`. `tokenForCall` returns no token without a host, reuses a token until `RENEW_MARGIN_MS` before expiry, remembers `off` for `MODE_OFF_MEMORY_MS`, and shares one pending attach promise.
- `refuseWhenConfined` throws `DAEMON_CONFINED` only when a readable `Seccomp:` value parses to a non-zero safe integer; reader errors, missing fields, and unparsable values return without throwing.
- `policyEvidenceOf` returns `unavailable` when the base policy load throws; overlay read or parse errors return `fault` with `codeOf(error)`. `sandboxEvidenceOver` returns `unproven` for missing records, missing container ids, or caught errors, `verified` for an accepting verdict, and `failed` with the verdict property otherwise.
- `createControlAdmission.admit` returns immediately for `egress-phase` without a string `phase`. When a token member and gate are both present, a failed gate check throws `POLICY_DENIED`; it then calls `leases.guard`, and for required binding receipts writes a denial audit entry and throws `POLICY_DENIED` when no digest is returned, otherwise writes an `ok` audit entry.
- `parseCrewRequest` in `src/daemon/crew-host.ts` requires exact key sets per operation and throws `SCHEMA_INVALID` otherwise. `admitAll` releases reservations it created in a `finally` block.
- `startDaemon` throws `SCHEMA_INVALID` without a libpod client, `LOCK_CONFLICT` for `alive`, `timeout`, or `unknown` socket probes, `LOCK_CONFLICT` on listen `EADDRINUSE`, and `SCHEMA_INVALID` for other listen failures. In `serveOne`, methods in `CONCURRENT_METHODS` are fired subject to `MAX_IN_FLIGHT_FRAMES = 64`; other methods wait for `globalPending` to settle before dispatch.

## Connections

- `src/daemon/client.ts` depends on `src/daemon/channel.ts` for transport, timeouts, and selection params, plus error, state, status, metrics, correlation-id, lease, rollback, and session-path modules.
- `src/daemon/daemon.ts` depends on Node `net` and `perf_hooks`, the realm handle factory, session store and registry helpers, admission, leases, capability gate, break-glass, warm pool, health and budget wiring, and control-method helpers from sibling daemon files.
- `src/daemon/confinement-proof.ts` depends on policy, confinement derivation and graph parsing, break-glass config, timeout, and session store/container inspection types. `src/daemon/control-fence.ts` depends on audit append, capability-gate types, lease guarding, and the switch-receipt check type.
- `src/daemon/ensure.ts` depends on filesystem reads, catalogue errors, `sleep`, and the `DaemonClient` and `ControlSelection` types.

## Review notes

- When reply shapes change, update the local validators in `src/daemon/client.ts` and `POLICY_MODE_FLAGS`, whose `Record<​PolicyMode, true>` must gain an entry for each new mode.
- Check that any new field carrying a token in `src/daemon/client.ts` or `src/daemon/daemon.ts` is not added to client properties, errors, or log calls present in these sources.
- For crew changes, preserve exact-key parsing, sorted deduplicated session locking in `crewPortsOver`, and reservation release in `admitAll`.
- For daemon dispatch changes, preserve validation before dispatch in `dispatchRequest`, the concurrent-versus-barrier split in `serveOne`, and reply encoding fallback through `refusalReply` in `writeReply` and `endSocket`.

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
