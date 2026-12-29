<!-- openwiki:v1 {"module":"src/daemon (2/6)","sourcesHash":"0222675153669e1a61d261ef964eae7b4c2be582d938ee2eca8db94986aa3a4b","sourceSha":"73a621fadeff0ebe5400751212d5de90b78acb94","sources":["src/daemon/client.ts","src/daemon/confinement-proof.ts","src/daemon/confinement.ts","src/daemon/control-fence.ts","src/daemon/control-server.ts","src/daemon/crew-host.ts","src/daemon/daemon.ts"]} -->
# src/daemon (2/6)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the daemon control plane: the typed client, socket server, admission guards, and dispatch that operate per-session sandboxes, tools, leases, crews, and confinement proofs.

## Interface

- `src/daemon/client.ts` exports `DaemonStatus`, `DaemonClient`, `ConnectDaemonOptions`, `selectionOf`, `sendDown`, `attachCapability`, `connectDaemon`, and `wireOutcome`. `DaemonClient` provides `status`, `up`, `call`, `rollbackPlan`, `rollbackExecute`, `metrics`, optional `lease`, and `close`.
- `src/daemon/daemon.ts` exports `StartDaemonOptions`, `StartedDaemon`, `buildDaemonHandle`, and `startDaemon`. Within the given source, it calls `wireOutcome`, `createControlServer`, `createControlAdmission`, `runConfinementProof`, `sandboxEvidenceOver`, `createDaemonCrews`, and `runCrewRequest`.
- `src/daemon/control-server.ts` exports `KnownControlRequest`, `ControlServerOptions`, `ControlServer`, and `createControlServer`, with `open`, `fail`, and `drain` on the returned server.
- `src/daemon/control-fence.ts` exports `GuardedControlMethod`, `ControlAdmissionDeps`, `ControlAdmission`, and `createControlAdmission`.
- `src/daemon/confinement.ts` exports `refuseWhenConfined`; `src/daemon/confinement-proof.ts` exports `SandboxEvidenceDeps`, `sandboxEvidenceOver`, `ProofSession`, `ConfinementProofDeps`, `buildConfinementProof`, and `runConfinementProof`.
- `src/daemon/crew-host.ts` exports `CrewControlResult`, `runCrewRequest`, `DaemonCrewsDeps`, and `createDaemonCrews`.

## Contracts

- `connectDaemon` in `src/daemon/client.ts` validates the selection before opening a socket, copies its params, and increments a request id per call. After `close()`, `request` throws `REALM_NOT_ACTIVE`; in-flight calls are not cancelled by that flag.
- Every client method validates the reply shape and throws `SCHEMA_INVALID` on mismatch. `up` also requires the returned `sessionId` to equal the selected session id. `selectionOf` throws `POLICY_DENIED` for an empty or unresolvable root.
- Reply errors in `src/daemon/client.ts` are rethrown as `RealmError` with the reply code and cause code; a present `detail` must pass `isControlErrorDetail` or the call throws `SCHEMA_INVALID`. Non-`RealmError` send failures map to `SCHEMA_INVALID`.
- `withReadBytes` accepts a `Base64` read content only when re-encoding the decoded bytes reproduces the input exactly, otherwise `SCHEMA_INVALID`. `wireOutcome` converts only `read`/`found` outcomes above `MAX_NUMBER_ARRAY_BYTES` to base64.
- `attachCapability` treats a first-request `SCHEMA_INVALID` as an older daemon and returns `undefined`, retrying once without the `client` member when one was sent. A second SIWS challenge, or a challenge with no identity, throws `SCHEMA_INVALID`. In `connectDaemon`, a cached token is reused until `RENEW_MARGIN_MS` before expiry; a mode-off answer is cached for `MODE_OFF_MEMORY_MS`; concurrent `tokenForCall` callers share one pending attach. A `call` whose error cause is `CAPABILITY_SESSION_STALE` clears the matching held token, re-attaches, and retries once.
- `refuseWhenConfined` in `src/daemon/confinement.ts` throws `DAEMON_CONFINED` only when the `Seccomp:` value parses to a non-zero safe integer; a throwing reader or missing/malformed field returns without throwing.
- `createControlAdmission` in `src/daemon/control-fence.ts` returns early for `egress-phase` without a string `phase`. When a gate exists and a `token` member is present, a failed check throws `POLICY_DENIED`; the lease `guard` then runs; a required binding receipt that yields no digest writes a `POLICY_DENIED` audit entry and throws `POLICY_DENIED`. Admitted calls write a `control.<​method>` result audit entry.
- `createControlServer` in `src/daemon/control-server.ts` caps unordered in-flight dispatches at 64 across connections, waits for pending work before ordered methods, and excludes `up` from `drain`. Oversized lines get the oversized reply and close the socket; malformed or unknown-method lines get refusal replies without dispatch.
- `parseCrewRequest` in `src/daemon/crew-host.ts` accepts only exact key sets per op and throws `SCHEMA_INVALID` otherwise. `admitAll` releases every reservation it created in a `finally` block.
- `policyEvidenceOf` in `src/daemon/confinement-proof.ts` returns `unavailable` when the base policy cannot load, `none` with no overlay, and `fault` with `codeOf(error)` when the overlay is relative, unreadable, or malformed. `sandboxEvidenceOver` returns `unproven` for missing records/containers and for any caught failure.

## Connections

- `src/daemon/client.ts` depends on `src/daemon/channel.ts` for transport and timeouts, `src/core/errors.ts`, `src/core/states.ts`, `src/core/status.ts`, `src/session/paths.ts`, `src/observe/ids.ts`, `src/observe/metrics.ts`, and `src/daemon/lease-reply.ts`.
- `src/daemon/daemon.ts` depends on the realm handle, session registry and locks (`src/daemon/sessions.ts`, `src/daemon/method-locks.ts`, `src/daemon/admission.ts`), startup maintenance, lease, break-glass, directory-grant, warm-pool, health, budget, dataplane, and clean-room wiring, plus `src/session/store.ts` and `src/runtime/*` adapters.
- `src/daemon/confinement-proof.ts` depends on `src/core/confinement-proof.ts`, `src/core/confinement-derive.ts`, `src/core/policy.ts`, and the session store and container inspect seams. `src/daemon/crew-host.ts` depends on `src/session/crew.ts`, `src/session/crew-store.ts`, and `src/fs/root.ts`.

## Review notes

- Check that any new `PolicyMode`, state, status label, or error code still compiles and validates in `src/daemon/client.ts`, since its known-value lists are derived from `STATES`, `STATUS_LABELS`, `ERROR_CODES`, and a `Record<​PolicyMode, true>`.
- Check token handling in `src/daemon/client.ts`: the token must stay in the `held` closure, never on the returned object, and the stale-token retry must remain single-shot.
- Check lock ordering and bounds in `src/daemon/daemon.ts` and `src/daemon/crew-host.ts`: crew `withSessions` sorts and deduplicates session ids before taking access then session locks, and `down` takes the access lock before the session lock.
- Check that new control methods get a `METHOD_RULES` entry, a `parseControlSelection` case, a timeout entry, and, if mutating and non-`tool`, a `createControlAdmission` guard or an explicit exclusion like the `dataplane` list ops in `src/daemon/daemon.ts`.
- Check reply-shape validators against the daemon's actual result shapes, especially digest format, integer `seq` fields, and the optional `DaemonStatus` members.

<!-- openwiki:generated -->

## Files

- `src/daemon/client.ts`
- `src/daemon/confinement-proof.ts`
- `src/daemon/confinement.ts`
- `src/daemon/control-fence.ts`
- `src/daemon/control-server.ts`
- `src/daemon/crew-host.ts`
- `src/daemon/daemon.ts`
