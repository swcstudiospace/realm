<!-- openwiki:v1 {"module":"src/daemon (1/5)","sourcesHash":"7406c063ad04b61e5a5c082abdb0493aaf3c9323b7a0d93f0bf8766ebd34c39f","sourceSha":"21168a1ef876ead69cce7ae8c64d695986cf5461","sources":["src/daemon/admission.ts","src/daemon/boundary.ts","src/daemon/break-glass-control.ts","src/daemon/break-glass.ts","src/daemon/broker-core.ts","src/daemon/broker-tickets.ts","src/daemon/budget-wiring.ts","src/daemon/channel.ts","src/daemon/clean-room-guard.ts","src/daemon/clean-room-host.ts"]} -->
# src/daemon (1/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This slice of `src/daemon` implements daemon-owned session admission, control-channel transport, boundary snapshots, break-glass grants, credential brokering, budget observation, and clean-room admission and hosting.

## Interface

- `src/daemon/admission.ts` exports `AdmissionLedgerOptions` and `AdmissionLedger` with synchronous `reserve()`, `markUnproven()`, `release()`, `committedCount()`, `reservedCount()`, and `isCommitted()`. `cleanRoomSeamsOver` in `src/daemon/clean-room-host.ts` calls `reserve()`, `release()`, and `markUnproven()` for clean rooms.
- `src/daemon/channel.ts` exports `CONTROL_METHODS`, `CONTROL_TIMEOUT_MS`, `SOCKET_TIMEOUT_MS`, `MAX_CONTROL_LINE_BYTES`, `SOCKET_MODE`, request/reply types, `parseControlSelection()`, `encodeRequest()`/`decodeRequest()`, `encodeReply()`/`decodeReply()`, `sendRequest()`, `createControlLineReader()`, `ensureSocketDir()`, `chmodSocket()`, `DaemonAbsentError`, and `SentRequestError`.
- `src/daemon/boundary.ts` exports `BoundaryDaemonDeps`, `runSnapshotBoundary()` for daemon-side execution, and `requestBoundarySnapshot()` for socket clients; the latter calls `parseControlSelection()` and `sendRequest()` from `src/daemon/channel.ts`.
- `src/daemon/break-glass.ts` exports `BreakGlassOptions`, `BreakGlassStatusView`, `BreakGlass`, and `startBreakGlass()`. `src/daemon/break-glass-control.ts` exports `breakGlassSessionOf()`, `runBreakGlass()`, and `runBreakGlassApprove()`, dispatching to `request`/`revoke`/`list`/`status`/`approve` on a `Pick<​BreakGlass, …>`.
- `src/daemon/broker-core.ts` exports `BrokerCredential`, `BrokerGrant`, `BrokerResolver`, `BrokerCapabilityStatus`, `EMPTY_BROKER_STATUS`, `BrokerOptions`, `Broker`, `BrokerRequester`, and `createBroker()`. `src/daemon/broker-tickets.ts` exports `TICKET_PATTERN`, `TicketBrokerOptions`, and `createTicketBroker()`, wrapping a `BrokerRequester`.
- `src/daemon/budget-wiring.ts` exports `DaemonBudgetOptions` and `startDaemonBudgetMonitor()`. `src/daemon/clean-room-guard.ts` exports `CleanRoomGuard` and `createCleanRoomGuard()`. `src/daemon/clean-room-host.ts` exports `CleanRoomSeamSources`, `cleanRoomSeamsOver()`, `CleanRoomHostDeps`, and `runVerifyClean()`.

## Contracts

- `AdmissionLedger` rejects a non-integer or `<​ 1` `maxSessions` with `SCHEMA_INVALID`. `reserve()` is a no-op for an already committed id; otherwise it counts the union of `recordedIds()`, `#reserved`, and `#unproven`, optionally invokes `evictWarm` once at the bound and re-reads `recordedIds()`, then throws `AdmissionRefusedError` (`POLICY_DENIED`, detail `(N of M sandboxes active)`) if still at the bound. `release()` only deletes from `#reserved`/`#unproven`; `markUnproven()` moves an id from `#reserved` to `#unproven`.
- `runSnapshotBoundary()` throws `SCHEMA_INVALID` when `boundary` is undefined. `requestBoundarySnapshot()` propagates a reply error code via `makeRealmError()` and returns the result only if `isBoundaryResult()` confirms the key set, string/array/boolean types, integer `seq`, and SHA-256 hex digests.
- `BreakGlass.request()` caps stored reason at 200 chars, refuses non-`pending` transitions and ceiling/protected-path violations with `POLICY_DENIED`, and enforces `MAX_PENDING = 16`, `MAX_RECORDS = 64`. `#change()` writes the audit begin line before `store.save()`, rolls memory and store back if the end line throws, and `#refuse()` writes an audit pair before throwing. `runBreakGlassApprove()` refuses any frame carrying a `token` member with `POLICY_DENIED` before other checks; `runBreakGlass()` requires exact key sets per `op`.
- `createBroker().request()` applies, in code order: the 120/60 s guard window, request-shape validation (`SCHEMA_INVALID`), per-capability rate-window room, the admission audit write, then declared-capability, `active` state, fence, host/path allowlist, `admitCapability`, and `admitEgress` checks before charging the capability window and calling `resolve`. Unknown capabilities fall through as legacy `git`.
- `createTicketBroker()` sweeps expired tickets on each call, refuses issue at `MAX_LIVE_TICKETS = 16`, rate-limits redemption at 120/60 s, and deletes a ticket on first presentation before comparing capability/host/path, so mismatches consume it. `revokeAll()` clears all live tickets.
- `createCleanRoomGuard().run()` verifies an `exec` token when a gate exists, then enforces a per-caller in-flight limit (default 2) with `POLICY_DENIED`, decrementing in `finally`. `cleanRoomPolicyOf()` deletes `confinement` and `brokers` and empties `workspaceRoots`, `credentialAllow`, and `egressAllow`; `runVerifyClean()` derives isolation from the observed handle and refuses with `POLICY_DENIED` when derivation returns undefined.
- In `src/daemon/channel.ts`, oversized lines produce `oversizedLineReply()` with null id, `ensureSocketDir()` refuses a run directory not exactly `0700` and owned by the current uid, and dial/write failures are distinguished from post-write failures via `DaemonAbsentError` versus `SentRequestError`.

## Connections

`src/daemon/admission.ts` depends only on `makeRealmError`/`RealmError` from `src/core/errors.ts`. `src/daemon/channel.ts` depends on `src/core/errors.ts`, `src/core/timeout.ts`, and `src/session/paths.ts`. `src/daemon/boundary.ts` depends on `src/budgets/snapshot-admission.ts`, `src/session/checkpoint-lineage.ts`, `src/quotas/quotas.ts`, and `src/events/lifecycle-events.ts`. `src/daemon/break-glass.ts` depends on `src/core/break-glass.ts`, `src/session/break-glass-store.ts`, and `src/audit/log.ts`. Both broker files depend on `src/core/broker-registry.ts` and `src/audit/log.ts`. `src/daemon/budget-wiring.ts` depends on `src/budgets/disk-monitor.ts` and `src/budgets/footprint.ts`. `src/daemon/clean-room-host.ts` depends on `src/session/clean-room.ts`, `src/session/clean-room-stage.ts`, and the daemon `SessionRegistry` from `src/daemon/sessions.ts`.

## Review notes

- Check that `recordedIds()` is re-read wherever committed counts are computed, and that `evictWarm` cannot admit a second distinct id past the bound.
- Check audit ordering: begin line before mutation, end line after, rollback on end-line failure in `BreakGlass.#pair()`/`#change()` and refusal-before-resolution in both broker files.
- Check that rate windows and ticket expiry use the monotonic clock, that capability windows are charged only after allowlist checks, and that tickets are consumed before binding comparison.
- Check exact-key frame validation in `parseControlSelection()`, `runBreakGlass()`, and broker frame parsers, and that `CONTROL_TIMEOUT_MS` mirrored constants still match their source constants.
- Check that `cleanRoomPolicyOf()` deletions and the observed-isolation derivation in `runVerifyClean()` stay aligned, and that `startDaemonBudgetMonitor()` still skips `unbound` sessions and sessions without a budget gate.

<!-- openwiki:generated -->

## Files

- `src/daemon/admission.ts`
- `src/daemon/boundary.ts`
- `src/daemon/break-glass-control.ts`
- `src/daemon/break-glass.ts`
- `src/daemon/broker-core.ts`
- `src/daemon/broker-tickets.ts`
- `src/daemon/budget-wiring.ts`
- `src/daemon/channel.ts`
- `src/daemon/clean-room-guard.ts`
- `src/daemon/clean-room-host.ts`
