<!-- openwiki:v1 {"module":"src/doctor (2/2)","sourcesHash":"7381e3e663affa3f5828a7605c55c527964d7c426021629711b0d97ce7faecb3","sourceSha":"58247bcf2a2bcfb4386a1b17a9251a3778df4522","sources":["src/doctor/host-checks.ts","src/doctor/latency-slo-check.ts","src/doctor/lease-check.ts","src/doctor/multi-stack-check.ts","src/doctor/muse-ssh-check.ts","src/doctor/omp-plugin-check.ts","src/doctor/quota-check.ts","src/doctor/runtime-checks.ts","src/doctor/warm-pool-check.ts","src/doctor/workspace-check.ts"]} -->
# src/doctor (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements individual doctor checks that inspect recorded state, runtime reachability, and host integration status and return structured pass, warn, or fail results.

## Interface

- `src/doctor/host-checks.ts` exports `hostPluginsCheck`, `HostPluginsCheckResult`, and `HostPluginsCheckOptions`; the result id is `host-plugins`.
- `src/doctor/latency-slo-check.ts` exports `latencySloCheck`, `summarizeLatencies`, `DEFAULT_LATENCY_BUDGET_MS`, `LatencyBudgetMs`, `LatencySummaryMs`, `LatencyBaseline`, and `LatencySloCheckOptions`; it returns the `CheckResult` type imported from `src/doctor/checks.ts`.
- `src/doctor/lease-check.ts` exports only `leaseCheck`; its result and options interfaces are file-local, with result id `session-leases`.
- `src/doctor/multi-stack-check.ts` exports `multiStackCheck`, `MultiStackObservation`, `MultiStackReading`, `MultiStackProbe`, `MultiStackCheckResult`, and `MultiStackCheckOptions`.
- `src/doctor/muse-ssh-check.ts` exports `museSshCheck`, `MuseSshReading`, `MuseSshProbe`, and `MuseSshCheckOptions`.
- `src/doctor/omp-plugin-check.ts` exports `ompPluginCheck`, `MIN_OMP_VERSION`, `OmpPluginCheckOptions`, `OmpPluginTarget`, `OmpPluginReading`, and `OmpPluginProbe`.
- `src/doctor/quota-check.ts` exports `quotaCheck` and `QuotaCheckOptions`, returning `disk-quotas`.
- `src/doctor/runtime-checks.ts` exports `runtimeChecks`, `runtimeRootsCheck`, `driverSocketCheck`, `gatewayCheck`, `defaultConnectGateway`, `defaultConnectDriver`, and the `RuntimeCheckId`, `RuntimeCheckStatus`, `RuntimeCheckResult`, `PathStats`, `PathReading`, and `RuntimeCheckOptions` types.
- `src/doctor/warm-pool-check.ts` exports `warmPoolCheck`, `WarmPoolProbe`, and `WarmPoolCheckOptions`; its reading type is file-local.
- `src/doctor/workspace-check.ts` exports `workspaceTraversableCheck` and `WorkspaceCheckOptions`.

No caller outside these files is shown in the given source, apart from type imports from `src/doctor/checks.ts`.

## Contracts

- `hostPluginsCheck` in `src/doctor/host-checks.ts` returns `fail` when the hosts directory or any listed receipt check raises, `warn` for drift, unreadable owned entries, or unreadable presence markers, and otherwise `pass`; absent hosts or receipts produce `no host plugin installed`, upgraded to `warn` if markers are unreadable.
- `latencySloCheck` in `src/doctor/latency-slo-check.ts` returns only `pass` or `warn` in the shown code: unreadable, timed-out, missing, or invalid baselines warn, and exceeding either p95 budget warns. `summarizeLatencies` sorts a copy and returns zeroed values for empty input.
- `leaseCheck` in `src/doctor/lease-check.ts` is synchronous. Policy loading failure warns, `leases.mode` `off` passes without listing the store, store listing failure fails, unreadable records fail, and fenced, overdue, or truncated listings warn.
- `multiStackCheck` in `src/doctor/multi-stack-check.ts` passes for zero or one stack, fails when at least two stacks share an owner uid, warns for multiple stacks across owners, and fails when the probe raises. Per-process read failures are skipped in the default probe.
- `museSshCheck` in `src/doctor/muse-ssh-check.ts` fails when its probe raises, warns when not installed, when markers are unreadable, or when installed with no live session, and passes only when `museSshSessionStatus` yields `active`.
- `ompPluginCheck` in `src/doctor/omp-plugin-check.ts` applies gates in order: probe failure, not installed, unreadable or below-minimum version, missing or unreadable extension target, unreadable markers, no live sessions, version major above `VERIFIED_OMP_MAJOR`, then pass.
- `quotaCheck` in `src/doctor/quota-check.ts` warns when inventory collection fails or times out, fails on the first quota breach recorded, otherwise warns on the first near-cap or short-projection condition, and merges the event-spool finding through `withEventSpoolFinding`.
- `runtimeChecks` in `src/doctor/runtime-checks.ts` returns one `runtime-roots` failure when `config` is undefined, otherwise returns roots, driver-socket, and gateway results in that order. `runtimeRootsCheck` reports at most one finding per root; any failing finding fails the item, otherwise an omitted private root warns. Socket and gateway checks fail on missing configuration, wrong type or mode, or connection failure.
- `warmPoolCheck` in `src/doctor/warm-pool-check.ts` returns only `pass` or `warn` in the shown code, including when its probe throws.
- `workspaceTraversableCheck` in `src/doctor/workspace-check.ts` warns when no root is configured, fails for missing, uninspectable, symlinked, or non-directory roots and for directories lacking other-execute, and passes when other-execute is set.

## Connections

These files depend on `../core/errors.js`, `../core/timeout.js`, `../core/policy.js`, `../core/lease-contract.js`, `../host/adapter.js`, `../host/manifest.js`, `../host/presence.js`, `../host/runtimes.js`, `../host/types.js`, `../fs/canonicalize.js`, `../quotas/inventory.js`, `../quotas/quotas.js`, `../runtime/config.js`, `../session/lease.js`, `../session/warm-pool.js`, `./checks-host.js`, and `./event-spool-check.js`, as imported by each file. Several checks construct fallback host environments with `home` set to the state directory, an empty environment map, and empty `pathDirs`.

## Review notes

Check status precedence when adding branches, especially in `src/doctor/omp-plugin-check.ts`, `src/doctor/host-checks.ts`, and `src/doctor/quota-check.ts`, where earlier conditions mask later ones. Check every injected seam still has the same default and timeout behaviour, the `RealmError` code fallback to `SCHEMA_INVALID` where present, and that detail strings are built only from the identifiers, counts, modes, versions, and catalogue codes shown in the existing constructions.

<!-- openwiki:generated -->

## Files

- `src/doctor/host-checks.ts`
- `src/doctor/latency-slo-check.ts`
- `src/doctor/lease-check.ts`
- `src/doctor/multi-stack-check.ts`
- `src/doctor/muse-ssh-check.ts`
- `src/doctor/omp-plugin-check.ts`
- `src/doctor/quota-check.ts`
- `src/doctor/runtime-checks.ts`
- `src/doctor/warm-pool-check.ts`
- `src/doctor/workspace-check.ts`
