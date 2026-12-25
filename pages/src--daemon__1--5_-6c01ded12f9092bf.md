<!-- openwiki:v1 {"module":"src/daemon (1/5)","sourcesHash":"059efa6a32ca809c08e7a884fd6db0aea04e997b426236b5c0a22b1577051837","sourceSha":"4548e97512c28b602bb631fa32869ff9ffa25585","sources":["src/daemon/admission.ts","src/daemon/boundary.ts","src/daemon/break-glass-control.ts","src/daemon/break-glass.ts","src/daemon/broker-core.ts","src/daemon/broker-tickets.ts","src/daemon/budget-wiring.ts","src/daemon/channel.ts","src/daemon/clean-room-guard.ts","src/daemon/clean-room-host.ts"]} -->
# src/daemon (1/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements daemon-owned admission, control-channel handling, credential brokering, break-glass grants, boundary snapshots, budget monitoring, and clean-room execution for sessions.

## Interface

- `src/daemon/admission.ts` exports `AdmissionLedgerOptions` and `AdmissionLedger` with `reserve`, `markUnproven`, `release`, `committedCount`, `reservedCount`, and `isCommitted`; `AdmissionRefusedError` is internal.
- `src/daemon/boundary.ts` exports `BoundaryDaemonDeps`, `runSnapshotBoundary`, and `requestBoundarySnapshot`; the latter calls `parseControlSelection` and `sendRequest` from `src/daemon/channel.ts`.
- `src/daemon/break-glass-control.ts` exports `breakGlassSessionOf`, `runBreakGlass`, and `runBreakGlassApprove`, which dispatch to a `Pick<​BreakGlass, …>` service. `src/daemon/break-glass.ts` exports `BreakGlassTimer`, `BreakGlassOptions`, `BreakGlassStatusView`, `BreakGlass`, and `startBreakGlass`.
- `src/daemon/broker-core.ts` exports `BrokerCredential`, `BrokerGrant`, `BrokerResolver`, `BrokerCapabilityStatus`, `EMPTY_BROKER_STATUS`, `BrokerOptions`, `Broker`, `BrokerRequester`, and `createBroker`. `src/daemon/broker-tickets.ts` exports `TICKET_PATTERN`, `TicketBrokerOptions`, and `createTicketBroker`, whose returned object has `request` and `revokeAll`.
- `src/daemon/budget-wiring.ts` exports `DaemonBudgetOptions` and `startDaemonBudgetMonitor`.
- `src/daemon/channel.ts` exports wire and filesystem helpers including `CONTROL_METHODS`, `CONTROL_TIMEOUT_MS`, `SOCKET_TIMEOUT_MS`, `SOCKET_MODE`, `MAX_CONTROL_LINE_BYTES`, `parseControlSelection`, `selectionParams`, `isRecord`, `isControlMethod`, `encodeRequest`, `decodeRequest`, `encodeReply`, `decodeReply`, `DaemonAbsentError`, `SentRequestError`, `sendRequest`, `createControlLineReader`, `oversizedLineReply`, `ensureSocketDir`, and `chmodSocket`, plus associated types.
- `src/daemon/clean-room-guard.ts` exports `CleanRoomGuard` and `createCleanRoomGuard`. `src/daemon/clean-room-host.ts` exports `CleanRoomSeamSources`, `CleanRoomHostDeps`, `cleanRoomSeamsOver`, and `runVerifyClean`.

## Contracts

- `AdmissionLedger` requires integer `maxSessions >= 1`, else throws `SCHEMA_INVALID`. Already-committed ids return from `reserve` unchanged; a distinct id at the bound first invokes optional `evictWarm`, re-reads `recordedIds`, then throws `AdmissionRefusedError` with code `POLICY_DENIED` and detail `(<​count> of <​max> sandboxes active)`. Committed count is the union size of recorded, reserved, and unproven ids, de-duplicated in that order. `markUnproven` moves an id from reserved to unproven; `release` deletes it from both.
- `runSnapshotBoundary` throws `SCHEMA_INVALID` when `boundary` is undefined, selects a live `entry.handle.budgets` gate when present otherwise builds `snapshotAdmissionFor`, and logs and emits after `takeBoundarySnapshot` returns. `requestBoundarySnapshot` rethrows reply errors via `makeRealmError(code, causeCode)` and throws `SCHEMA_INVALID` unless `isBoundaryResult` passes exact key, type, integer-`seq`, and SHA-256 hex checks.
- `runBreakGlass` requires exact key sets per `op` and throws `SCHEMA_INVALID` otherwise, converting errors via `refusalReply`. `runBreakGlassApprove` throws `POLICY_DENIED` if `token` is present before other validation, and validates `requestId` and optional `ttlSeconds`. `BreakGlass.request` parses grant, redacted-truncated reason, and TTL, refuses with `POLICY_DENIED` when disabled, outside ceiling, unresolved, covering or inside a protected path, or at `MAX_PENDING = 16`, and prunes finished records beyond `MAX_RECORDS = 64`. `approve` re-resolves and re-checks the grant, refuses non-pending records with `POLICY_DENIED` and unknown ids with `SCHEMA_INVALID`, and caps TTL via `grantedTtlSeconds`. `revoke` refuses finished records. All changes go through `#pair`: begin audit precedes the store write, work failure writes an end line and rethrows, and end-line failure invokes undo. `liveFor` derives status from the clock on each call and returns `[]` on store-read error; `sweep` records expired active grants and does not rethrow per-record expiry failures.
- `createBroker.request` charges a 120-per-60,000 ms guard window on the monotonic clock, validates exact `{host, path[, capability]}` shape, `HOST_PATTERN`, and `isGenericRequestPath`, normalizes path per capability kind, checks per-capability window room without charging, writes an admission audit line, then checks declared capability, `readState() === "active"`, optional fence, host and path allowlists, optional capability and egress admission, charges the capability window, and resolves. Audit failures are wrapped as `AUDIT_WRITE_FAILED` unless already `RealmError`; refusals update tallies and `describe` exposes no credential.
- `createTicketBroker` sweeps expired tickets on issue, refuses issue at `MAX_LIVE_TICKETS = 16`, stores the broker grant for `TICKET_TTL_MS = 10,000` monotonic ms, and on redeem deletes the ticket before comparing capability, host, and path, then rechecks active state and fence. Redemption attempts are limited to 120 per 60,000 ms.
- `src/daemon/channel.ts` caps lines at `MAX_CONTROL_LINE_BYTES = 1,048,576`, caps error `detail` at 200 printable-ASCII characters, requires exactly one of `result` or `error` in replies, and throws `SCHEMA_INVALID` for malformed frames. `ensureSocketDir` creates missing state and run directories at `0o700` and refuses an existing run directory that is not a directory, not mode `0o700`, or not owned by the current uid. `chmodSocket` applies `0o600` and maps failure to `SCHEMA_INVALID`. `sendRequest` maps missing-listener dial errors to `DaemonAbsentError` and post-write reply failures to `SentRequestError`.
- `createCleanRoomGuard` optionally checks an `exec.argv` verdict through the capability gate, derives the caller from the verified principal or session, refuses at 2 in-flight rooms per caller with `POLICY_DENIED`, and decrements in a `finally`. `runVerifyClean` in `src/daemon/clean-room-host.ts` builds a narrowed policy deleting `confinement` and `brokers` and emptying workspace roots, credential allowlist, and egress allowlist, derives isolation from the observed handle, and refuses with `POLICY_DENIED` when the derived isolation is undefined or the staged path escapes the ceiling.

## Connections

These files depend on `src/core/errors.ts` for `RealmError`, `makeRealmError`, and `ErrorCode`, and variously on `src/audit/log.ts`, `src/core/break-glass.ts`, `src/core/broker-registry.ts`, `src/budgets/snapshot-admission.ts`, `src/budgets/disk-monitor.ts`, `src/session/checkpoint-lineage.ts`, `src/session/break-glass-store.ts`, `src/session/clean-room.ts`, `src/session/clean-room-stage.ts`, `src/fs/root.ts`, `src/events/lifecycle-events.ts`, `src/observe/logger.ts`, and `src/daemon/sessions.ts`. Within the module, `src/daemon/clean-room-host.ts` consumes `AdmissionLedger` and `SessionRegistry`, `src/daemon/broker-tickets.ts` wraps a `BrokerRequester` from `src/daemon/broker-core.ts`, and `src/daemon/boundary.ts` and `src/daemon/break-glass-control.ts` use types and helpers from `src/daemon/channel.ts` and `src/daemon/seams.ts`.

## Review notes

Check exact-key validation and mirrored constants in `src/daemon/channel.ts` against their sources, since several bounds are duplicated rather than imported. Check union counting in `AdmissionLedger.#countIn` when an id appears in more than one set, and that `evictWarm` is only invoked for a distinct id at the bound. Check audit ordering in `BreakGlass.#pair` and broker and ticket flows, especially undo, result lines, and that credentials and tickets are never written to audit inputs. Check monotonic versus wall-clock use in broker windows, ticket expiry, and grant expiry. Check that `BreakGlass.#resolve` and protected-path comparison use real paths consistently at request and approve time.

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
