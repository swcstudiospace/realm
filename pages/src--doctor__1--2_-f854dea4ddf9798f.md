<!-- openwiki:v1 {"module":"src/doctor (1/2)","sourcesHash":"cb41dcbb8f632dfb40b86e75312767c2925918bdb4658bc10da04ce751b577f8","sourceSha":"58247bcf2a2bcfb4386a1b17a9251a3778df4522","sources":["src/doctor/anchor-check.ts","src/doctor/capability-checks.ts","src/doctor/checks-host.ts","src/doctor/checks.ts","src/doctor/confinement-check.ts","src/doctor/dev-tools-check.ts","src/doctor/drift-check.ts","src/doctor/event-spool-check.ts","src/doctor/fix.ts","src/doctor/gateway-store-check.ts","src/doctor/heal.ts"]} -->
# src/doctor (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements the `realm doctor` health checks and the bounded repairs that `realm doctor --fix`/heal can apply for them.

## Interface

`src/doctor/checks.ts` exports `runChecks(options: DoctorOptions): Promise<​readonly CheckResult[]>`, `isDesktopImageRef`, `defaultRunCommand`, `defaultConnectSocket`, and the types `CheckId`, `CheckStatus`, `CheckResult`, `DoctorOptions`, `AgentOsProbe`, `AgentOsReading`, and `WriteReading`; `src/doctor/heal.ts` uses `runChecks` as its default diagnosis. Leaf checks are exported per file: `anchorCheck` in `src/doctor/anchor-check.ts`; `capabilityTokensCheck` in `src/doctor/capability-checks.ts`; `hostBinaryPinsFromEnv`, `hostBinariesCheck`, `hostBinaryDigests`, `HOST_BINARY_HASH_TIMEOUT_MS`, `kernelHardeningCheck`, `defaultReadPtraceScope`, `readOmpPresence`, `readMuseSshPresence`, and `museSshSessionStatus` in `src/doctor/checks-host.ts`; `confinementCheck` in `src/doctor/confinement-check.ts`; `devToolsCheck` in `src/doctor/dev-tools-check.ts`; `driftCheck` in `src/doctor/drift-check.ts`; `eventSpoolFinding` and `withEventSpoolFinding` in `src/doctor/event-spool-check.ts`; `gatewayStoreCheck` in `src/doctor/gateway-store-check.ts`; and `applySafeFixes`, `provisionPrivateRoots`, `makeWorkspaceRootTraversable`, `FixRefusal`, and `FixAction` in `src/doctor/fix.ts`. `src/doctor/heal.ts` exports `runHeal` and `workspaceBindingFinding` plus the `HealOptions`, `HealReport`, `HealFinding`, and `HealActionRecord` types.

## Contracts

`runChecks` returns results in its constructed order: the `REGISTERED` array, then runtime checks, `confinement`, `hostPlugins`, `capabilityTokens`, `ompPlugin`, `diskQuotas`, `attachLatencySlo`, `desktop`, `gatewayStore`, `multiStack`, `museSsh`, `anchor`, `workspaceTraversable`, `envDrift`, `devTools`, `sessionLeases`, and `warmPool`. A `CheckResult` carries `id`, `status` (`pass`/`warn`/`fail`), `detail`, and `fix`; in `src/doctor/checks.ts` the `fix` is `null` on the `pass` returns shown. Checks mostly convert probe or load errors into a result rather than propagating them: `anchorCheck` maps a throwing probe to `warn`, a corrupt keypair to `fail`, `failed > 0` or `pending > 0` to `warn`, and otherwise `pass`; `capabilityTokensCheck` maps an unloadable policy to `warn`, `mode: "off"` to `warn`, a missing keyring to `warn`, and its other guard classes to `fail`; `confinementCheck` maps an unloadable policy to `warn` and a fault, tokens-off, or widened overlay to `fail`; `devToolsCheck` and `driftCheck` use `warn` for their fault, missing, stale, drifted, and unreadable outcomes shown and never return `fail` in the code given. `hostBinariesCheck` and `kernelHardeningCheck` in `src/doctor/checks-host.ts` return only `pass` or `warn`. `gatewayStoreCheck` returns `fail` when the process directory cannot be listed or when two or more own-uid gateway processes share a store, and skips individual processes that exit or cannot be read. In `src/doctor/fix.ts`, repairs preflight before writing, pin directories with `O_DIRECTORY|O_NOFOLLOW`, verify descriptor identity/owner before and after each mutation, change modes with `fchmodSync` only, create missing leaves through the pinned parent's `/proc/self/fd` path, never mutate on dry-run, and throw `FixRefusal` with any already-applied actions retained in `applied`. `makeWorkspaceRootTraversable` only adds the other-execute bit to the bound root itself. In `src/doctor/heal.ts`, `runHeal` throws `RealmError("SCHEMA_INVALID")` when exactly one of `policyPath`/`runtimeConfig` is set, runs at most `MAX_HEAL_ATTEMPTS` (3) repair rounds, repairs only the ids in `CHECK_REPAIRS`/`FINDING_REPAIRS` plus failing pre-diagnosis findings, treats `control-channel` and `agentos` warnings as repairable while other warnings are not, does not retry a refused repair within the run, and reports `healthy` only when the final diagnosis has no remaining failing ids.

## Connections

`src/doctor/checks.ts` depends on `node:child_process`, `node:fs`, and `node:path`, on the policy loader and error catalogue in `src/core`, on Podman/OpenShell runtime probes, on the daemon socket timeout and session paths, and on the sibling doctor modules it wires together. The leaf checks depend on their domain modules: `src/doctor/anchor-check.ts` on `src/audit/anchor.js`, `src/audit/checkpoint-chain.js`, and `src/audit/anchor-key.js`; `src/doctor/capability-checks.ts` on capability admission, keyring, identity-registry, policy, and runtime-config modules; `src/doctor/checks-host.ts` on `node:crypto`, `node:fs`, the timeout helper, host presence, and anchor-digest types; `src/doctor/confinement-check.ts` on confinement derive/graph/parity and policy loading; `src/doctor/dev-tools-check.ts` on the broker registry, policy loading, and the daemon file-token source; `src/doctor/drift-check.ts` on `src/health/drift.js`, `src/health/drift-store.js`, and session paths; `src/doctor/event-spool-check.ts` on `src/events/spool.js`; `src/doctor/gateway-store-check.ts` on `/proc` reads via `node:fs/promises`, the timeout helper, and filesystem canonicalisation. `src/doctor/fix.ts` depends only on `node:fs`, `node:path`, `RealmError`, and `sessionsDirOf`; `src/doctor/heal.ts` depends on `src/doctor/checks.ts`, `src/doctor/fix.ts`, runtime roots, session paths, and the workspace registry.

## Review notes

When changing a check, verify the exact values interpolated into `detail` and `fix` (several checks include counts, modes, catalogue codes, a public key, or a configured path), that any new check is placed deliberately in the `runChecks` return order rather than appended by default, and that injected seams in `DoctorOptions` and the per-check options still bypass filesystem, process, and socket access in tests. For `src/doctor/checks-host.ts`, check the env-pin parsing in `hostBinaryPinsFromEnv`, including the supervisor digest fallback and the exact 64-lowercase-hex pin test, and that version/hash reads stay inside `probeTimeoutMs`/`hashTimeoutMs`. For `src/doctor/fix.ts` and `src/doctor/heal.ts`, check that preflight refusal still happens before any write, that dry-run still performs no mutation, that `FixRefusal.applied` is preserved, and that heal gains no repair path for an id absent from `CHECK_REPAIRS` or `FINDING_REPAIRS`.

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
