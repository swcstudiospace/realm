<!-- openwiki:v1 {"module":"src/daemon (5/6)","sourcesHash":"08d9550029caf2fc5ed3cfffccbef668f36c04ec10bf549f0ff7f531356aaa48","sourceSha":"73a621fadeff0ebe5400751212d5de90b78acb94","sources":["src/daemon/seams.ts","src/daemon/session-budgets.ts","src/daemon/sessions.ts","src/daemon/siws-step.ts","src/daemon/spawn-env.ts","src/daemon/startup.ts","src/daemon/state-records.ts","src/daemon/swarm-receiver.ts"]} -->
# src/daemon (5/6)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides the daemon's per-session registries, health loops, startup maintenance, production construction seams, and small control, filesystem, environment, and swarm helpers.

## Interface

- `src/daemon/sessions.ts` exports `SessionRegistry`, `SessionEntry`, `resolveSelection`, `withSessionLock`, `isSessionLockHeld`, `reserveAdmission`, `settleFailedCreate`, `unboundSnapshot`, `codeOf`, `catalogueCauseOf`, `catalogueCode`, `SessionHealth`, `refreshInputOfSnapshot`, `refreshInputOfThrown`, `upLockWaitMs`, `downLockWaitMs`, and timing constants.
- `src/daemon/seams.ts` exports `BuildDaemonHandleOptions`, `StatusResult`, `egressWidener`, `rootsWidened`, `statusResult`, `sessionQuotaUsage`, `requireSelection`, `workspaceRootOf`, `runtimeInputAt`, `refusalReply`, `removeSocketFile`, `supervisorsOver`, `libpodOf`, `defaultExec`, `defaultConnectSocket`, `probeSocketAlive`, `SocketProbe`, `AnchorCadenceOptions`, `AnchorCadenceSources`, `enqueueRollbackReceiptDigest`, and `startAnchorCadence`.
- `src/daemon/session-budgets.ts` exports `runSessionBudgets`; within the supplied sources it calls `refusalReply` from `src/daemon/seams.ts`. `src/daemon/startup.ts` and `src/daemon/seams.ts` call `codeOf` from `src/daemon/sessions.ts`.
- `src/daemon/startup.ts` exports `runStartupMaintenance`, `startupNoticeOf`, `adoptionVerdictOver`, `startupReapSeamsOver`, `sweepRootsOf`, `StartupReport`, `RemovalCause`, `AdoptionVerdictDeps`, and related constants.
- `src/daemon/siws-step.ts` exports `siwsStepOf`; `src/daemon/spawn-env.ts` exports `daemonSpawnEnv`; `src/daemon/state-records.ts` exports `writeStateRecord` and `readStateRecords`; `src/daemon/swarm-receiver.ts` exports `signSwarmCall`, `createSwarmReceiver`, `swarmReceiverFor`, and their types. Other callers are not shown in the supplied sources.

## Contracts

- `resolveSelection` re-verifies an admitted entry's pin and workspace-derived id, producing `POLICY_DENIED` with `SANDBOX_NAME_IN_USE` on mismatch; unknown workspaces must bind under policy roots and the ceiling, producing `POLICY_DENIED` with `PATH_ESCAPE` or `SCHEMA_INVALID` for an id mismatch.
- `withSessionLock` queues per session id in arrival order; a waiter exceeding `waitMs` is removed and rejects with `TOOL_TIMEOUT` without running its function. The lock releases when the holder settles.
- `runSessionBudgets` accepts only `diskMb`, `execWallMs`, and `writeBytesPerMin` numeric values; other keys or shapes throw `SCHEMA_INVALID`. A missing handle throws `REALM_NOT_ACTIVE`, a missing budget gate throws `POLICY_DENIED`, reads return current budgets, and tightening appends an audit entry.
- `sessionQuotaUsage` returns `undefined` on failure rather than throwing, shares one in-flight or recent walk per session, waits at most 250 ms per caller, and projects usage from complete checkpoint records only.
- `refusalReply` forwards a `RealmError` cause code and forwards detail only when `isControlErrorDetail` accepts it; `codeOf` maps non-`RealmError` values to `INTERNAL_ERROR`, and `catalogueCauseOf` returns only catalogue codes.
- `SessionHealth` probes only an active, non-stopping session and prevents overlapping ticks. Refresh dispatch occurs only when `sessionRefresh === "on"`; revive attempts are bounded, share one in-flight run, and wait `delayMs * attempt` before each attempt.
- `principalBatchWindow` in `src/daemon/seams.ts` caps each tick at 64 lines and `AUDIT_LINE_MAX_BYTES`, checks opened-file identity against the path, leaves incomplete trailing lines unconsumed, and drops over-bound complete lines after charging their scanned length.
- `runStartupMaintenance` rethrows reap or registry-cleanup failure after emitting a partial report and does not call `serve`; later maintenance failures are counted in the report. It calls `serve` before hydrating adopted sessions.
- `writeStateRecord` writes `${file}.tmp` then renames it; `readStateRecords` skips non-`.json` names and reports each unparseable or incomplete record through `unreadable`, except that a missing directory returns an empty list without that callback.
- `swarmReceiverFor` returns `undefined` unless the dataplane flag, realm format, absolute swarm root, and a key of at least 32 characters are present.

## Connections

The supplied files depend on audit chains, digests, reconciliation, and logging; policy, budget, error, state, lease, and status contracts; filesystem pinning, sweeping, session storage, and workspace registries; lifecycle classification and adoption; quotas and inventory; libpod, AgentOS, OpenShell, session execution, egress, and hardening runtimes; metrics and logging; and Node filesystem, path, crypto, child-process, timer, and socket facilities.

## Review notes

Check changes to catalogue-code filtering before log or wire output, lock queue removal and release ordering, single-flight usage-walk pruning, anchor pseudonym omission, startup deadline accounting and report fields, environment allowlist additions, state-record permissions, and the byte-exact Python JSON representation used by `signSwarmCall`.

<!-- openwiki:generated -->

## Files

- `src/daemon/seams.ts`
- `src/daemon/session-budgets.ts`
- `src/daemon/sessions.ts`
- `src/daemon/siws-step.ts`
- `src/daemon/spawn-env.ts`
- `src/daemon/startup.ts`
- `src/daemon/state-records.ts`
- `src/daemon/swarm-receiver.ts`
