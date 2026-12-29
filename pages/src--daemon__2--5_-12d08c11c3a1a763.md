<!-- openwiki:v1 {"module":"src/daemon (2/5)","sourcesHash":"241afdfb779babffd66816819e0960fbe9f92ce221f24635a5cc14aa0256385c","sourceSha":"5310ee6a7f0d5f165ba218a1ba00a077369042c7","sources":["src/daemon/client.ts","src/daemon/confinement-proof.ts","src/daemon/confinement.ts","src/daemon/control-fence.ts","src/daemon/crew-host.ts","src/daemon/daemon.ts","src/daemon/dataplane-audit.ts","src/daemon/dataplane-budgets.ts","src/daemon/dataplane-control.ts"]} -->
# src/daemon (2/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/daemon` is the daemon's control-plane: the typed client hosts use to reach it, its single-owner server and method dispatch, and the admission, confinement, crew and dataplane checks around mutating calls.

## Interface

- `src/daemon/client.ts`: `DaemonClient` and `DaemonStatus`; `connectDaemon(socketPath, selection, options)`, `selectionOf(workspaceRoot)`, `sendDown(socketPath, workspaceRoot)`, `attachCapability(ask, base, loadSiwsIdentity)`, `ConnectDaemonOptions`. Hosts call `status`, `up`, `call`, `rollbackPlan`, `rollbackExecute`, `metrics`, optional `lease`, and `close`.
- `src/daemon/daemon.ts`: `startDaemon(options)` returning `StartedDaemon` (`socketPath`, `done`, `stop()`, `session()`, `committedCount()`, `isCommitted()`), `buildDaemonHandle(options)`, `StartDaemonOptions`.
- `src/daemon/confinement.ts`: `refuseWhenConfined(readStatus?)`.
- `src/daemon/confinement-proof.ts`: `sandboxEvidenceOver(deps)`, `buildConfinementProof(deps, sessionId, session)`, `runConfinementProof(id, deps, resolved)`.
- `src/daemon/control-fence.ts`: `createControlAdmission(deps)` returning `ControlAdmission.admit(...)`; `GuardedControlMethod`, `ControlAdmissionDeps`.
- `src/daemon/crew-host.ts`: `createDaemonCrews(deps)`, `runCrewRequest(service, params)`, `DaemonCrewsDeps`, `CrewControlResult`.
- `src/daemon/dataplane-audit.ts`: `createAuditRepairer(deps)` with `detect(session)` and `advanceFenced()`.
- `src/daemon/dataplane-budgets.ts`: `createBudgetExtensions(client, stateDir, capacity?, options?)` with `declareCapacity()` and `tick(sessionId, gate)`.
- `src/daemon/dataplane-control.ts`: `runDataplaneControl(id, context, params)`.

## Contracts

- `src/daemon/client.ts` fixes one canonical selection at construction, validates `up` and `status` selection shapes before opening a socket, and checks every reply shape; a mismatch, an invalid error `detail`, or a non-serialisable request becomes `SCHEMA_INVALID`, and a daemon `reply.error` is rethrown as a `RealmError` with its catalogue `code`/`causeCode`. `up` also requires the reply `sessionId` to equal the selected one. `close()` is idempotent, later requests throw `REALM_NOT_ACTIVE`, and in-flight requests keep their per-method `CONTROL_TIMEOUT_MS` bound. `selectionOf` maps an unresolvable root to `POLICY_DENIED`.
- The capability token in `src/daemon/client.ts` lives only in the `connectDaemon` closure, is shared by concurrent callers through one pending attach, is renewed `120_000` ms before expiry, and a mode-off or pre-capability daemon (signalled by `SCHEMA_INVALID` on the first attach) is re-asked after `60_000` ms. A second SIWS challenge or a challenge with no identity is `SCHEMA_INVALID`; tokens and challenges over the stated length bounds are rejected.
- `src/daemon/confinement.ts` throws `DAEMON_CONFINED` only when the `Seccomp:` field of `/proc/self/status` parses to a non-zero integer; an unreadable file or absent/malformed field passes.
- `src/daemon/control-fence.ts` admits `egress-phase`, `snapshot-boundary`, `verify-clean` and `dataplane` by mapping each to a stand-in tool (`rollback`, `checkpoint_create`, `run_code`, `exec`), checking a present `token` against the gate when one exists (`POLICY_DENIED` on failure), then the lease `fence`, then, for `egress-phase` only when configured, the binding receipt. A read-only `egress-phase` frame with no `phase` string is always admitted. Every admitted or receipt-refused call writes one `control.<​method>` audit line; that write is on the admission path.
- `src/daemon/daemon.ts` refuses a live, timed-out or unknown socket probe with `LOCK_CONFLICT`, removes only a proven-stale socket, runs startup maintenance before opening the gate, refuses pending-hydration sessions with `REALM_NOT_ACTIVE`, and lets a `down` that leaves no live session arm shutdown after its reply. Concurrent methods (`tool`, `status`, `metrics`, `doctor`, `broker`, `lease`, `dataplane`) are capped at 64 in flight across connections; all other methods act as ordering barriers.
- `src/daemon/crew-host.ts` accepts only exact key sets per op (`SCHEMA_INVALID` otherwise), reserves every uncommitted member then releases its own reservations even on refusal, and takes session locks in sorted order with a `120_000` ms wait.
- `src/daemon/confinement-proof.ts` returns `unproven` sandbox evidence when there is no container, the session is not `active`, or the record/inspect cannot be read; inspect is bounded at `5_000` ms. An unloadable policy file yields `unavailable` comparison; an unreadable or malformed overlay yields `fault` with the catalogue code.
- `src/daemon/dataplane-control.ts` validates each op's members with length and range bounds (`SCHEMA_INVALID`) and throws `POLICY_DENIED` when the runtime, daemon ops or swarm receiver is absent.

## Connections

- `src/daemon/client.ts` depends on `src/daemon/channel.ts` (`sendRequest`, timeouts, selection helpers), `src/core/errors.ts`, `src/core/states.ts`, `src/core/status.ts`, `src/session/paths.ts`, `src/observe/ids.ts`, `src/observe/metrics.ts` and `src/daemon/lease-reply.ts`.
- `src/daemon/daemon.ts` composes `src/realm/compose.ts`, `src/session/store.ts`, `src/runtime/*`, `src/capability/gate.ts`, and sibling daemon modules for leases, crews, break-glass, clean room, rollback, warm pool, health, budgets and startup reap.
- `src/daemon/control-fence.ts` uses `src/audit/log.ts`, `src/capability/gate.ts`, `src/daemon/lease-service.ts` and `src/daemon/switch-receipt.ts`; `src/daemon/crew-host.ts` uses `src/session/crew.ts`, `src/session/crew-store.ts`, `src/fs/root.ts` and `src/daemon/admission.ts`.
- `src/daemon/dataplane-audit.ts` and `src/daemon/dataplane-budgets.ts` talk to substrate only through `src/knowledge/dataplane-client.ts`; `src/daemon/confinement-proof.ts` issues proofs via `src/core/confinement-proof.ts`.

## Review notes

- In `src/daemon/client.ts`, check that new reply fields get a shape guard, that `POLICY_MODE_FLAGS` still covers every `PolicyMode`, and that the token never reaches a property, log line or error.
- In `src/daemon/daemon.ts`, check selection resolution, lock-wait and reply-allowance arithmetic, the concurrent/barrier method split, and that teardown removes registry, ledger, lease, reconciler and audit state together.
- In `src/daemon/control-fence.ts` and `src/daemon/crew-host.ts`, check stand-in tool mappings, sorted lock acquisition and reservation release on every exit path.
- In `src/daemon/dataplane-audit.ts`, check that a damaged chain is fenced locally before any substrate call and that a segment is installed only when its root matches the resealed record.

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
