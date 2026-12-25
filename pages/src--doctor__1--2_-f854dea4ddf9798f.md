<!-- openwiki:v1 {"module":"src/doctor (1/2)","sourcesHash":"e0db917b4910fcb1edd132986e3519228650a24c478bd4089a605eb328308c27","sourceSha":"21168a1ef876ead69cce7ae8c64d695986cf5461","sources":["src/doctor/anchor-check.ts","src/doctor/capability-checks.ts","src/doctor/checks-host.ts","src/doctor/checks.ts","src/doctor/confinement-check.ts","src/doctor/dev-tools-check.ts","src/doctor/drift-check.ts","src/doctor/event-spool-check.ts","src/doctor/fix.ts","src/doctor/gateway-store-check.ts","src/doctor/heal.ts"]} -->
# src/doctor (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/doctor` implements the `realm doctor` diagnostics, their ordered aggregation, and the bounded `realm doctor --fix`/heal repairs built on them.

## Interface

`src/doctor/checks.ts` exports `runChecks(options: DoctorOptions): Promise<​readonly CheckResult[]>`, `CheckId`, `CheckStatus`, `CheckResult`, `DoctorOptions`, `AgentOsProbe`/`AgentOsReading`, `WriteReading`, `isDesktopImageRef`, `defaultRunCommand`, and `defaultConnectSocket`, and re-exports `ConnectSocket`, `MuseSshProbe`/`MuseSshReading`, and `MIN_OMP_VERSION`/`OmpPluginProbe`/`OmpPluginReading`/`OmpPluginTarget`. `runChecks` is called by `runHeal` in `src/doctor/heal.ts` as its default diagnosis.

Per-item entry points called by `runChecks` include `anchorCheck` (`src/doctor/anchor-check.ts`), `capabilityTokensCheck` (`src/doctor/capability-checks.ts`), `hostBinariesCheck`/`kernelHardeningCheck`/`hostBinaryPinsFromEnv`/`defaultReadPtraceScope` (`src/doctor/checks-host.ts`), `confinementCheck` (`src/doctor/confinement-check.ts`), `devToolsCheck` (`src/doctor/dev-tools-check.ts`), `driftCheck` (`src/doctor/drift-check.ts`), and `gatewayStoreCheck` (`src/doctor/gateway-store-check.ts`). `src/doctor/checks-host.ts` also exports `hostBinaryDigests`, `HOST_BINARY_HASH_TIMEOUT_MS`, `readOmpPresence`, `readMuseSshPresence`, and `museSshSessionStatus`; `src/doctor/event-spool-check.ts` exports `eventSpoolFinding` and `withEventSpoolFinding`.

`src/doctor/fix.ts` exports `applySafeFixes`, `provisionPrivateRoots`, `makeWorkspaceRootTraversable`, `FixRefusal`, `FixAction`, `ProtectedLocations`, and `SafeFixOptions`. `src/doctor/heal.ts` exports `runHeal`, `workspaceBindingFinding`, `HealOptions`, `HealReport`, `HealFinding`, `HealActionRecord`, and related types, using the `fix.ts` functions as default seams.

## Contracts

`CheckResult` in `src/doctor/checks.ts` is `{id, status: "pass"|"warn"|"fail", detail, fix}`; in the shown code `fix` is `null` on `pass` returns and a string otherwise. `runChecks` runs `REGISTERED` checks concurrently, shares one lazily created Podman probe across `podmanCheck`/`podmanServiceCheck`, then appends runtime, confinement, host-plugins, capability-tokens, omp-plugin, disk-quotas, latency, desktop, gateway-store, multi-stack, muse-ssh, anchor, workspace-traversable, env-drift, dev-tools, session-leases, and warm-pool results in that return order.

Several checks convert thrown probe errors to results instead of propagating: `anchorCheck` returns `warn` on any probe throw and `fail` only for `corrupt`; `capabilityTokensCheck` returns `warn` on policy-load failure, `warn` for a missing keyring and `fail` for other guard classes in `guardClass`; `confinementCheck` and `devToolsCheck` return `warn` when their probe throws; `gatewayStoreCheck` returns `fail` only when listing `procDir` fails and skips individual unreadable processes. `driftCheck` returns only `pass`/`warn` in the shown branches. `hostBinariesCheck` and `kernelHardeningCheck` return only `pass`/`warn`.

In `src/doctor/fix.ts`, `applySafeFixes`, `provisionPrivateRoots`, and `makeWorkspaceRootTraversable` throw `FixRefusal` (a `RealmError` with code `SCHEMA_INVALID`) with `applied` retaining actions already applied; `dryRun: true` skips `applyAction` calls. `runHeal` in `src/doctor/heal.ts` throws `RealmError("SCHEMA_INVALID")` if exactly one of `policyPath`/`runtimeConfig` is present, runs at most `MAX_HEAL_ATTEMPTS = 3` repair rounds, treats `fail` plus `control-channel`/`agentos` `warn` as repairable, records checks without a `CHECK_REPAIRS` entry as `unsupported`, and marks a repair kind `refused` as terminal for that heal.

## Connections

`src/doctor/checks.ts` depends on `node:child_process`, `node:fs`, `node:path`, and on `../contract/validate.js`, `../core/errors.js`, `../core/policy.js`, `../core/timeout.js`, `../runtime/openshell.js`, `../runtime/podman-probe.js`, `../runtime/session-execution.js`, `../runtime/config.js`, `../daemon/channel.js`, `../session/paths.js`, `../session/lease-monotonic.js`, `../runtime/desktop-attach.js`, plus sibling doctor modules. `src/doctor/anchor-check.ts` depends on `../audit/anchor.js`, `../audit/checkpoint-chain.js`, and `../audit/anchor-key.js`; `src/doctor/capability-checks.ts` on `../capability/admit.js`, `../capability/keyring.js`, `../capability/identity-registry.js`, `../contract/validate.js`, `../core/policy.js`, and `../runtime/config.js`; `src/doctor/confinement-check.ts` on `../capability/admit.js`, `../core/confinement-derive.js`, `../core/confinement-graph.js`, `../core/confinement-parity.js`, `../core/errors.js`, and `../core/policy.js`; `src/doctor/dev-tools-check.ts` on `../contract/validate.js`, `../core/broker-registry.js`, `../core/policy.js`, and `../daemon/file-token-source.js`; `src/doctor/drift-check.ts` on `../health/drift.js`, `../health/drift-store.js`, and `../session/paths.js`; `src/doctor/gateway-store-check.ts` on `../core/errors.js`, `../core/timeout.js`, `../fs/canonicalize.js`, and `../host/receipt.js`; `src/doctor/checks-host.ts` on `node:crypto`, `node:fs`, `../core/timeout.js`, `../runtime/podman-probe.js`, `../session/paths.js`, `../host/presence.js`, and `../audit/anchor-digests.js`. `src/doctor/heal.ts` depends on `../core/errors.js`, `../runtime/config.js`, `../session/paths.js`, `../session/workspace-registry.js`, `./checks.js`, and `./fix.js`.

## Review notes

Check any change to `REGISTERED` or to the spread order in `runChecks` against the full `CheckId` union, and check that a new id is added to `CHECK_REPAIRS` in `src/doctor/heal.ts` only if a repair seam exists. Verify interpolated `detail`/`fix` values per check: for example `anchorCheck` interpolates counts and `publicKey`, `hostBinariesCheck` interpolates version and a 12-character digest prefix, and `stateDirCheck`/`sessionStoreCheck`/`controlChannelCheck` interpolate paths in `fix`. When changing probe seams (`DoctorOptions`, `AnchorProbe`, `ConfinementProbe`, `DevToolsProbe`, `GatewayStoreCheckOptions`, `SafeFixOptions.stageHook`), verify both the injected-seam path and the default filesystem/process path. For `src/doctor/fix.ts`, verify preflight ordering, `verifyPin` re-checks before each mutation, and that `FixRefusal.applied` is preserved through `runHeal`'s refusal record.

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
