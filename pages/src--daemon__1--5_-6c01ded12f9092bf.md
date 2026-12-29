<!-- openwiki:v1 {"module":"src/daemon (1/5)","sourcesHash":"f91ee1fa0e8bfd37d6c6b6da1b2e7fe4b4d308ecda0c3dd533375ca1324b4e45","sourceSha":"f07cdafbecc3bda9d24bcb5f818d2cdfc0a2e8c3","sources":["src/daemon/admission.ts","src/daemon/artefact-scan.ts","src/daemon/boundary.ts","src/daemon/break-glass-control.ts","src/daemon/break-glass.ts","src/daemon/broker-core.ts","src/daemon/broker-tickets.ts","src/daemon/budget-wiring.ts","src/daemon/channel.ts","src/daemon/clean-room-guard.ts","src/daemon/clean-room-host.ts"]} -->
# src/daemon (1/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

The daemon modules in this group implement session admission, the control-channel wire protocol, and daemon-owned services for break-glass grants, credential brokering, boundary snapshots, disk budgets, artefact scanning, and clean-room verification.

## Interface

- `src/daemon/admission.ts`: `AdmissionLedger` and `AdmissionLedgerOptions`, with synchronous `reserve`, `markUnproven`, `release`, `committedCount`, `reservedCount`, and `isCommitted`.
- `src/daemon/artefact-scan.ts`: `scanArtefact(content)` returning finding strings.
- `src/daemon/boundary.ts`: `BoundaryDaemonDeps`, `runSnapshotBoundary` for the daemon side, and `requestBoundarySnapshot` for the client side over `sendRequest`.
- `src/daemon/break-glass-control.ts`: `breakGlassSessionOf`, `runBreakGlass`, and `runBreakGlassApprove`, dispatching to a `BreakGlass` service.
- `src/daemon/break-glass.ts`: `BreakGlass`, `BreakGlassOptions`, `BreakGlassStatusView`, `BreakGlassTimer`, and `startBreakGlass`.
- `src/daemon/broker-core.ts`: `BrokerCredential`, `BrokerGrant`, `BrokerResolver`, `BrokerCapabilityStatus`, `BrokerOptions`, `Broker`, `BrokerRequester`, `EMPTY_BROKER_STATUS`, and `createBroker`.
- `src/daemon/broker-tickets.ts`: `TICKET_PATTERN`, `TicketBrokerOptions`, and `createTicketBroker`, wrapping a `BrokerRequester`.
- `src/daemon/budget-wiring.ts`: `DaemonBudgetOptions` and `startDaemonBudgetMonitor` over a `SessionRegistry`.
- `src/daemon/channel.ts`: `CONTROL_METHODS`, `CONTROL_TIMEOUT_MS`, `SOCKET_TIMEOUT_MS`, `SOCKET_MODE`, `MAX_CONTROL_LINE_BYTES`, control request/reply types, `parseControlSelection`, `encodeRequest`/`decodeRequest`, `encodeReply`/`decodeReply`, `sendRequest`, `createControlLineReader`, `ensureSocketDir`, `chmodSocket`, `DaemonAbsentError`, and `SentRequestError`.
- `src/daemon/clean-room-guard.ts`: `CleanRoomGuard` and `createCleanRoomGuard`; `src/daemon/clean-room-host.ts`: `CleanRoomSeamSources`, `cleanRoomSeamsOver`, `CleanRoomHostDeps`, and `runVerifyClean`, which uses `AdmissionLedger` through its seams.

## Contracts

- `AdmissionLedger` rejects a non-integer or sub-one `maxSessions` with `SCHEMA_INVALID`; `reserve` is a no-op for an already-committed id, calls `evictWarm` once at the bound before refusing, and otherwise throws a `POLICY_DENIED` error whose `detail` and message carry `(active of max sandboxes active)`; `release` clears only `#reserved` and `#unproven`, while a persisted record remains committed via `recordedIds`.
- `scanArtefact` reports `forbidden type: <​kind> executable` for ELF, PE, and Mach-O magic prefixes and `secret pattern <​n>` for matches in `SECRET_VALUE_PATTERNS` over a latin1 decoding; findings contain no matched text.
- `runSnapshotBoundary` throws `SCHEMA_INVALID` for an undefined boundary; `requestBoundarySnapshot` rethrows a reply error's catalogue code and validates the result field-by-field, including SHA-256 hex digests, before returning it.
- `runBreakGlass` enforces exact key sets per `op`; `runBreakGlassApprove` refuses any frame carrying `token` with `POLICY_DENIED` before other checks; `breakGlassSessionOf` throws `SCHEMA_INVALID` when the derived session id differs from the selected one.
- `BreakGlass.request` caps pending requests at 16 and prunes finished records beyond 64; `approve` re-resolves the grant and refuses non-pending records with `POLICY_DENIED` and unknown ids with `SCHEMA_INVALID`; every change is wrapped in an audit begin/end pair where a failed begin blocks the write and a failed end runs the undo.
- `createBroker.request` applies a 120-per-60s guard window, validates host/path shape, checks the declared capability's rate window without charging it, writes an admission audit line, then checks state, fence, allowlists, capability and egress admission before charging the window and resolving; `describe` exposes counts and allowlists only.
- `createTicketBroker` holds at most 16 live tickets for 10,000 ms, consumes a ticket on first presentation regardless of match, rate-limits redemption to 120 per 60,000 ms, and `revokeAll` clears all live tickets.
- `parseControlSelection` throws `SCHEMA_INVALID` for unexpected keys or malformed members per method; request and reply lines are capped at 1,048,576 bytes, error `detail` is capped at 200 printable-ASCII characters, and `ensureSocketDir` refuses a run directory that is not a directory at mode 0700 owned by the current uid, while `chmodSocket` applies 0600.
- `createCleanRoomGuard.run` refuses with `POLICY_DENIED` when the gate verdict fails or a caller already has 2 rooms in flight, and decrements the count in a `finally`; `runVerifyClean` builds a policy with `confinement` and `brokers` deleted, empty `egressAllow` and `credentialAllow`, and refuses with `POLICY_DENIED` when the derived isolation from the observed handle is undefined.

## Connections

These files depend on `src/core/errors.ts` for `RealmError` and catalogue codes, `src/audit/log.ts` and `src/audit/redact.ts` for audit writes and secret patterns, `src/core/break-glass.ts` and `src/core/broker-registry.ts` for pure rules, `src/session/checkpoint-lineage.ts`, `src/session/clean-room.ts`, `src/session/clean-room-stage.ts`, and `src/session/break-glass-store.ts` for session services, `src/budgets/snapshot-admission.ts` and `src/budgets/disk-monitor.ts` for budget gates, and `src/daemon/sessions.ts` and `src/daemon/channel.ts` for the registry, resolved selections, and transport.

## Review notes

Check that `AdmissionLedger` stays synchronous with no I/O, that `recordedIds` is re-read where counts are computed, and that `evictWarm` cannot change the bound. Check audit ordering and rollback in `BreakGlass.#pair` and in broker admission/result writes, monotonic-clock use for all rate and ticket windows, single-consumption of tickets even on mismatch, exact-key validation in `channel.ts` and `break-glass-control.ts` against new frame members, per-method timeout values against the bounds they mirror, and that `cleanRoomPolicyOf` drops rather than empties `confinement` and `brokers`.

<!-- openwiki:generated -->

## Files

- `src/daemon/admission.ts`
- `src/daemon/artefact-scan.ts`
- `src/daemon/boundary.ts`
- `src/daemon/break-glass-control.ts`
- `src/daemon/break-glass.ts`
- `src/daemon/broker-core.ts`
- `src/daemon/broker-tickets.ts`
- `src/daemon/budget-wiring.ts`
- `src/daemon/channel.ts`
- `src/daemon/clean-room-guard.ts`
- `src/daemon/clean-room-host.ts`
