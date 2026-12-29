<!-- openwiki:v1 {"module":"src/doctor (1/2)","sourcesHash":"54326697be05c24ffd507f54e498fd3f80748c95501a0054897c974195e66935","sourceSha":"7147ff8103ae34007b257efcf0b8c1abc8115544","sources":["src/doctor/anchor-check.ts","src/doctor/capability-checks.ts","src/doctor/checks-host.ts","src/doctor/checks.ts","src/doctor/confinement-check.ts","src/doctor/dev-tools-check.ts","src/doctor/drift-check.ts","src/doctor/event-spool-check.ts","src/doctor/fix.ts","src/doctor/gateway-store-check.ts","src/doctor/heal.ts"]} -->
# src/doctor (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the `realm doctor` diagnostics, their ordered aggregation, and the bounded `realm doctor --fix`/heal repairs built on top of them.

## Interface

- `src/doctor/checks.ts` exports `runChecks`, `CheckResult`, `CheckId`, `CheckStatus`, `DoctorOptions`, `AgentOsProbe`/`AgentOsReading`, `WriteReading`, `isDesktopImageRef`, `defaultRunCommand`, and `defaultConnectSocket`, plus re-exports such as `ConnectSocket`, `MuseSshProbe`/`MuseSshReading`, and `MIN_OMP_VERSION`. `runChecks` is the composition point in the provided source: it runs the `REGISTERED` checks concurrently, then sequentially appends runtime, confinement, host-plugin, capability, disk-quota, latency, desktop, gateway-store, multi-stack, muse-ssh, anchor, workspace, drift, dev-tools, lease, and warm-pool results in that return order.
- Individual checks are exported from `src/doctor/anchor-check.ts` (`anchorCheck`, `AnchorReading`, `AnchorProbe`, `AnchorCheckOptions`), `src/doctor/capability-checks.ts` (`capabilityTokensCheck`), `src/doctor/confinement-check.ts` (`confinementCheck`, `ConfinementProbe`), `src/doctor/dev-tools-check.ts` (`devToolsCheck`, `DevToolsProbe`, `DevToolsCheckOptions`), `src/doctor/drift-check.ts` (`driftCheck`, `DriftCheckOptions`), and `src/doctor/gateway-store-check.ts` (`gatewayStoreCheck` and its option/result types).
- `src/doctor/checks-host.ts` exports `hostBinaryPinsFromEnv`, `hostBinariesCheck`, `hostBinaryDigests`, `HOST_BINARY_HASH_TIMEOUT_MS`, `kernelHardeningCheck`, `defaultReadPtraceScope`, `readOmpPresence`, `readMuseSshPresence`, and `museSshSessionStatus` with their input/result types. `src/doctor/event-spool-check.ts` exports `eventSpoolFinding` and `withEventSpoolFinding`, which folds a spool finding into an existing `CheckResult`.
- `src/doctor/fix.ts` exports `applySafeFixes`, `provisionPrivateRoots`, `makeWorkspaceRootTraversable`, `FixRefusal`, `FixAction`, `ProtectedLocations`, and `SafeFixOptions`. `src/doctor/heal.ts` exports `runHeal`, `workspaceBindingFinding`, and the `Heal*` types; internally it defaults to `runChecks` and to the three `src/doctor/fix.ts` functions.

## Contracts

- Every doctor item returns `{id, status: "pass"|"warn"|"fail", detail, fix}`; in the shown code `fix` is `null` on pass and a string otherwise. Precedence is explicit per check: in `src/doctor/anchor-check.ts` probe failure yields `warn`, then corrupt keypair `fail` outranks unreadable queues (`warn`), failed jobs (`warn`), and pending jobs (`warn`); in `src/doctor/capability-checks.ts` only a missing keyring is `warn` among guard classes, the rest are `fail`, and policy-load failure is `warn`.
- Several checks convert internal failure into a result rather than propagating from their entry point: `anchorCheck`, `confinementCheck`, and `devToolsCheck` catch probe throws as `warn`; `gatewayStoreCheck` catches an unreadable `/proc` listing as `fail` and skips individual unreadable processes; `driftCheck` never returns `fail` in the shown code.
- `src/doctor/fix.ts` validates all targets before any write, pins directories with `O_DIRECTORY|O_NOFOLLOW` descriptors, verifies device/inode/uid and `/proc/self/fd` identity before and after each mutation, and changes modes only via `fchmodSync`. There is no rollback: `FixRefusal.applied` retains actions already applied when a later step refuses, and `dryRun` skips the mutation loop.
- `src/doctor/heal.ts` runs at most `MAX_HEAL_ATTEMPTS` (3) repair rounds, executes one repair per kind per round (peers sharing a kind mirror the recorded outcome), treats a refused repair as terminal for that check/kind, stops after a round with no progress, and reports `healthy` only when no failing check or pre-diagnosis finding remains. `CHECK_REPAIRS` maps only `state-dir`, `session-store`, `runtime-roots`, `control-channel`, `agentos`, and `workspace-traversable`; everything else is recorded `unsupported` with the check's own fix text.

## Connections

- Checks read through seams in `src/core/policy.ts`, `src/core/errors.ts`, `src/core/timeout.ts`, `src/capability/admit.ts`, `src/capability/keyring.ts`, `src/audit/checkpoint-chain.ts`, `src/audit/anchor-key.ts`, `src/health/drift-store.ts`, `src/events/spool.ts`, `src/session/paths.ts`, and `src/runtime/*`; most checks also accept an injectable probe (`probe`, `lstat`, `runCommand`, `connectSocket`, `now`) that `runChecks` threads from `DoctorOptions`.
- `src/doctor/heal.ts` depends on `src/doctor/fix.ts`, `src/fs/root.ts`, `src/runtime/config.ts`, and `src/session/workspace-registry.ts`; daemon, attach, restart, and reap behaviour arrive only as injected `HealOptions` seams.

## Review notes

- Check result ordering and precedence when adding or editing a check: `runChecks` return order is the report order, and per-check early returns define the status, so a new branch can shadow an existing `fail`.
- Check that details and fixes are built only from counts, ids, modes, catalogue codes, and the anchor public key as the existing code does; do not widen them to policy values, token/key material, or file contents read by a probe.
- For `src/doctor/fix.ts` changes, verify preflight still precedes writes, pins are re-verified around every mutation, and partial application is surfaced via `FixRefusal.applied` rather than hidden.
- For `src/doctor/heal.ts` changes, verify a repair kind still executes once per round, refusals are not retried, dry-run records `would-apply` without calling mutation seams, and any new repair is added to `CHECK_REPAIRS`/`FINDING_REPAIRS` rather than improvised.

<!-- openwiki:generated -->

## Files

- `src/doctor/anchor-check.ts`
- `src/doctor/capability-checks.ts`
- `src/doctor/checks-host.ts`
- `src/doctor/checks.ts`
- `src/doctor/confinement-check.ts`
- `src/doctor/dev-tools-check.ts`
- `src/doctor/drift-check.ts`
- `src/doctor/event-spool-check.ts`
- `src/doctor/fix.ts`
- `src/doctor/gateway-store-check.ts`
- `src/doctor/heal.ts`
