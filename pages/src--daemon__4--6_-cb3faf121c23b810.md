<!-- openwiki:v1 {"module":"src/daemon (4/6)","sourcesHash":"3ca4a15c53bbe52b51ddaef21ebf3f65c69006ea51872b7c059b6522db04f233","sourceSha":"73a621fadeff0ebe5400751212d5de90b78acb94","sources":["src/daemon/git-credential-source.ts","src/daemon/git-isolated-repo.ts","src/daemon/health-wiring.ts","src/daemon/host-boot.ts","src/daemon/launch.ts","src/daemon/lease-reply.ts","src/daemon/lease-service.ts","src/daemon/main.ts","src/daemon/method-locks.ts","src/daemon/node-runtime.ts","src/daemon/reconcile.ts","src/daemon/record-owners.ts","src/daemon/rollback-methods.ts"]} -->
# src/daemon (4/6)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides daemon-side adapters for git credentials and repository isolation, health wiring, host-boot recording, process launch, lease fencing and wedge recovery, entry-point startup, per-session locking, startup reconciliation, record ownership, and rollback control methods.

## Interface

- `src/daemon/git-credential-source.ts` exports `childEnvironment`, `isUsableCredentialValue`, and `createHostCredentialResolver`; `src/daemon/git-isolated-repo.ts` exports `IsolatedRepository`, `ConfigLister`, `hostConfig`, and `isolateRepository`.
- `src/daemon/health-wiring.ts` exports `DaemonHealthOptions`, `DaemonHealthSource`, `DaemonHealthInputs`, and `startDaemonHealth`; `src/daemon/host-boot.ts` exports `HostBootRecorderOptions`, `HostBootRecorder`, and `createHostBootRecorder`.
- `src/daemon/launch.ts` exports `SpawnedProcess`, `SpawnDaemon`, `defaultSpawnDaemon`, `launchFilteredDaemon`, and `startDetachedDaemon`; the latter calls `launchFilteredDaemon` with `process.env`. `src/daemon/node-runtime.ts` exports `findNodeBinary`.
- `src/daemon/lease-reply.ts` exports `leaseReplyOf`; `src/daemon/lease-service.ts` exports `LeaseControlResult`, `WedgeOutcome`, `LeaseSession`, `LeaseServiceOptions`, `FenceGuardInput`, `LeaseService`, and `createLeaseService`.
- `src/daemon/main.ts` exports `DaemonSignal`, `DaemonStartOptions`, `DaemonDeps`, `ANCHOR_CADENCE_INTERVAL_MS`, `runDaemon`, `main`, and `installFailureHandlers`; `main` runs when the module is the direct entry.
- `src/daemon/method-locks.ts` exports `SessionAccess`, `MethodRule`, `METHOD_RULES`, `lockWaitMs`, and `SessionAccessLocks`; `src/daemon/reconcile.ts` exports `SessionReconcilePolicy`, `SessionReconcilerOptions`, `ReconcileOutcome`, `ReconcileSeedOutcome`, `SessionReconciler`, and `runReconcileSeeds`.
- `src/daemon/record-owners.ts` exports `RecordOwner`, `captureOwners`, and `ownerOfPath`; `src/daemon/rollback-methods.ts` exports `RollbackMethodContext`, `RollbackFrame`, `rollbackPlanReply`, and `rollbackExecuteReply`. Other callers are outside the shown excerpts.

## Contracts

- In `src/daemon/git-credential-source.ts`, child environment contains only `PATH`, `HOME`, and `XDG_CONFIG_HOME` from the caller plus four fixed prompt/notifier entries. Credential values must be non-empty, at most 4096 characters, and contain no code below `0x20` or `0x7f`. At most four resolves run concurrently; a fifth, an aborted `cancel`, a timeout (`15000` ms), non-zero exit, or unusable output yields `POLICY_DENIED` via the returned resolver, with child errors caught and discarded. `gh` mode returns username `x-access-token`; `git-helper` mode parses the last `username=`/`password=[redacted] lines from `git credential fill` output.
- In `src/daemon/git-isolated-repo.ts`, `isolateRepository` returns `undefined` when the root has no `.git` entry and throws `POLICY_DENIED` for symlinked `.git`, pointer files over 8192 bytes or with control characters, object alternates, symlinked checked entries (depth `32`, except `worktrees` at depth `0`), oversized workspace config, refused config keys (`include.path`, `includeif`, non-false `extensions.worktreeconfig`, non-false `commit.gpgsign`), and state-directory/repository overlap. Generated config carries only allowlisted data keys, appends `required=true` for each configured filter name, and ends with `core.bare=false`. Views are created under `<​stateDir>/git-views` at mode `0700` with config at `0600`; failure after view creation removes the view.
- In `src/daemon/health-wiring.ts`, `startDaemonHealth` returns `undefined` when `options.health` is absent. A toolchain-baseline load failure is logged as `drift.baseline_unavailable` and leaves `toolchains` undefined, which also omits `probeToolchains`. `policyDigestNow` logs `drift.policy_unreadable` and returns `undefined` on failure. Heal for an unregistered session returns `{outcome:"REALM_UNBOUND",healthy:false}` without dispatching.
- In `src/daemon/host-boot.ts`, `record` takes a token before parsing: an empty bucket (capacity 60, refill 1/s, computed from elapsed monotonic time) throws `POLICY_DENIED` and records nothing; malformed params or reports throw `SCHEMA_INVALID`. Only `attached`, `refused`, and `failed` phases are audited; audit failure logs `host.boot.audit_failed` and rethrows, after metrics and the first log line have been recorded.
- In `src/daemon/launch.ts`, `launchFilteredDaemon` calls the confinement refusal first. Under Bun it uses the first executable `node` in an absolute `PATH` directory from `src/daemon/node-runtime.ts`, or throws `REALM_NOT_ACTIVE`. The state directory is made `0700`, `daemon.log` opened append-only at `0600`, and the child is spawned detached with stdin ignored and both output streams directed to that descriptor.
- In `src/daemon/lease-reply.ts`, any reply whose `op` differs from the request, or whose grant/status/release fields miss their shape checks (fencing token, positive safe-integer `ttlMs`/`heartbeatMs`, string timestamps, holder match), throws `SCHEMA_INVALID`.
- In `src/daemon/lease-service.ts`, when `policy.mode` is not `enforce`, `control` throws `POLICY_DENIED`, `guard` and `sessionEnded` return immediately, and `tick` returns `[]`. In enforce mode, calls whose required capability is in `NON_MUTATING` bypass `guard`; other guard failures write one audit line and rethrow. `control` requires a live session for acquire/renew/release (`REALM_NOT_ACTIVE`), but not for `status` or `recover`. `tick` fences overdue held leases only after an unresponsive probe (bounded at 10000 ms), journals a reap receipt before destroying, retries reaps up to three attempts per session (bounds overridable via options), and never throws. The unref'd detector timer runs only while a live session has a lease record.
- In `src/daemon/main.ts`, `runDaemon` returns `0` after clean stop and `1` on start, shutdown, or listener failure, each failure emitting one coded line. Signals are registered before `startDaemon` is awaited; the first registered stop function wins. Only the uncaught-failure handlers call the injected `exit` (with `1`), after logging.
- In `src/daemon/method-locks.ts`, `SessionAccessLocks.run` grants immediately only when the queue is empty and the access is grantable; queued waiters are served first-come-first-served, a waiting exclusive blocks later shared requests, and a waiter not granted within `waitMs` is removed and rejected with `TOOL_TIMEOUT`. `lockWaitMs` subtracts the handler bound and reply allowance from the client bound, floored at `0`.
- In `src/daemon/reconcile.ts`, one flight per session is shared by concurrent triggers; a flight returns `LOCK_CONFLICT` without running when an operation holds the session. Only `OPENSHELL_START_FAILED`, `STARTUP_BUDGET_EXCEEDED`, and `PODMAN_MACHINE_DOWN` are retried, at most `delaysMs.length+1` attempts; other codes are terminal. `runReconcileSeeds` runs at most four flights concurrently and reports failures in seed order, counting a missing reconciler as `SCHEMA_INVALID`.
- In `src/daemon/record-owners.ts`, unreadable or missing records are counted with their error codes and contribute no owner; `ownerOfPath` returns the session with the longest containing workspace root, compared by path segment.
- In `src/daemon/rollback-methods.ts`, a null resolved entry throws `REALM_NOT_ACTIVE`; missing `toSeq` (plan) or `toSeq`/`planDigest` (execute) throws `SCHEMA_INVALID`. Errors after resolution become refusal replies; execute calls the optional fence guard before replay and re-checks the lease in its mutation gate.

## Connections

- Shared foundations: `../core/errors.js`, `../core/timeout.js`, `../contract/validate.js`, `../audit/log.js`, `../observe/logger.js`, `../observe/metrics.js`, `../events/emitter.js`.
- Git files depend on `../session/paths.js`, `./git-broker.js`, `./git-broker-host.js`, `../fs/canonicalize.js`, and `../tools/git-remote.js`.
- Health, lease, reconcile, and rollback files depend on `../health/*`, `../session/lease.js`, `../session/store.js`, `../session/warm-pool.js`, `../core/lease-contract.js`, `../lifecycle/*`, `../rollback/replay.js`, `../tools/dispatch.js`, and daemon siblings `./sessions.js`, `./warm-pool-host.js`, `./channel.js`, `./seams.js`.
- Launch and entry depend on `./confinement.js`, `./ensure.js`, `./spawn-env.js`, `./daemon.js`, `../runtime/*`, `../audit/anchor*.js`, `../doctor/*`, and `../knowledge/*`. Host-boot depends on `../host/boot-report.js`, `../host/capabilities.js`, and `../host/manifest.js`.

## Review notes

- Check any change to `CHILD_ENV_NAMES`, config allowlists in `src/daemon/git-isolated-repo.ts`, or `METHOD_RULES` classification: each widens what code outside the shown excerpts can reach or how requests serialize. Verify the new entry follows the same refusal codes.
- Check concurrency and timer changes against their bounds: credential resolve cap, seed concurrency of four, reap attempt cap, bucket refill arithmetic, and unref'd timers in `src/daemon/method-locks.ts`, `src/daemon/lease-service.ts`, and `src/daemon/reconcile.ts`.
- Check error-swallowing sites individually: credential resolution, drift baseline and policy reload, lease audit writes, rollback anchor enqueue, and log-sink fallbacks in `src/daemon/main.ts`. Each catches for a different stated reason and records a different subset of state.
- Check ordering-sensitive sequences: token-before-parse in host-boot, fence-then-journal-then-destroy in lease reaping, refusal-before-read in launch, and signal registration before daemon start.

<!-- openwiki:generated -->

## Files

- `src/daemon/git-credential-source.ts`
- `src/daemon/git-isolated-repo.ts`
- `src/daemon/health-wiring.ts`
- `src/daemon/host-boot.ts`
- `src/daemon/launch.ts`
- `src/daemon/lease-reply.ts`
- `src/daemon/lease-service.ts`
- `src/daemon/main.ts`
- `src/daemon/method-locks.ts`
- `src/daemon/node-runtime.ts`
- `src/daemon/reconcile.ts`
- `src/daemon/record-owners.ts`
- `src/daemon/rollback-methods.ts`
