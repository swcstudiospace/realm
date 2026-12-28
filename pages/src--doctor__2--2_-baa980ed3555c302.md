<!-- openwiki:v1 {"module":"src/doctor (2/2)","sourcesHash":"ada43dc1cb82eda0ee6a5fa9671797d29a627c9544dcd434109520c4b4123a06","sourceSha":"a593606b9042069503935172af870575ec152027","sources":["src/doctor/host-checks.ts","src/doctor/latency-slo-check.ts","src/doctor/lease-check.ts","src/doctor/multi-stack-check.ts","src/doctor/muse-ssh-check.ts","src/doctor/omp-plugin-check.ts","src/doctor/quota-check.ts","src/doctor/runtime-checks.ts","src/doctor/warm-pool-check.ts","src/doctor/workspace-check.ts"]} -->
# src/doctor (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements individual doctor checks, each returning an identifier, a `pass`/`warn`/`fail` status, a detail string, and a fix string or `null`.

## Interface

- `src/doctor/host-checks.ts` exports `HostPluginsCheckResult`, `HostPluginsCheckOptions`, and `hostPluginsCheck`.
- `src/doctor/latency-slo-check.ts` exports `LatencyBudgetMs`, `DEFAULT_LATENCY_BUDGET_MS`, `LatencySummaryMs`, `LatencyBaseline`, `summarizeLatencies`, `LatencySloCheckOptions`, and `latencySloCheck`.
- `src/doctor/lease-check.ts` exports only `leaseCheck`; its result and options interfaces are unexported.
- `src/doctor/multi-stack-check.ts` exports `MultiStackObservation`, `MultiStackReading`, `MultiStackProbe`, `MultiStackCheckResult`, `MultiStackCheckOptions`, and `multiStackCheck`.
- `src/doctor/muse-ssh-check.ts` exports `MuseSshReading`, `MuseSshProbe`, `MuseSshCheckOptions`, and `museSshCheck`.
- `src/doctor/omp-plugin-check.ts` exports `OmpPluginCheckOptions`, `OmpPluginTarget`, `OmpPluginReading`, `OmpPluginProbe`, `MIN_OMP_VERSION`, and `ompPluginCheck`.
- `src/doctor/quota-check.ts` exports `QuotaCheckOptions` and `quotaCheck`.
- `src/doctor/runtime-checks.ts` exports `RuntimeCheckId`, `RuntimeCheckStatus`, `RuntimeCheckResult`, `PathStats`, `PathReading`, `RuntimeCheckOptions`, `defaultConnectGateway`, `runtimeRootsCheck`, `driverSocketCheck`, `defaultConnectDriver`, `gatewayCheck`, and `runtimeChecks`.
- `src/doctor/warm-pool-check.ts` exports `WarmPoolProbe`, `WarmPoolCheckOptions`, and `warmPoolCheck`.
- `src/doctor/workspace-check.ts` exports `WorkspaceCheckOptions` and `workspaceTraversableCheck`.
- No external caller is shown in the given sources. Within them, `runtimeChecks` calls `runtimeRootsCheck`, `driverSocketCheck`, and `gatewayCheck`, and `quotaCheck` calls its unexported `quotaUsageCheck`.

## Contracts

- `hostPluginsCheck` in `src/doctor/host-checks.ts` returns `fail` when the hosts directory or any listed receipt check fails, `warn` for drift or unreadable presence markers, and otherwise `pass`. A symlinked or non-directory hosts path is converted to `PATH_ESCAPE`; a missing directory yields no receipt hosts.
- `latencySloCheck` in `src/doctor/latency-slo-check.ts` returns only `pass` or `warn`. A timeout, unreadable baseline, missing baseline, or over-budget p95 yields `warn`. `summarizeLatencies` copies before sorting and returns zeroes for empty input.
- `leaseCheck` in `src/doctor/lease-check.ts` is synchronous. Policy loading failure yields `warn`; lease-store listing failure or unreadable records yield `fail`; fenced, overdue, or truncated listings yield `warn`.
- `multiStackCheck` in `src/doctor/multi-stack-check.ts` returns `fail` when the probe throws or times out, `pass` for zero or one grouped stack, `fail` when at least two stacks share an owner uid, and `warn` for multiple stacks with distinct owners.
- `museSshCheck` in `src/doctor/muse-ssh-check.ts` returns `fail` only when its probe throws or times out. Not installed, unreadable markers, and installed without an active session yield `warn`.
- `ompPluginCheck` in `src/doctor/omp-plugin-check.ts` returns `fail` for probe failure, unreadable or below-minimum version, and missing or unreadable extension target. Not installed, unreadable markers, no live session, and a major version above 18 yield `warn`.
- `quotaUsageCheck` in `src/doctor/quota-check.ts` returns `warn` when the inventory read fails or times out, `fail` when a quota breach is recorded, and `warn` at 80% usage or projected exhaustion within 30 days.
- `runtimeChecks` in `src/doctor/runtime-checks.ts` returns one `runtime-roots` `fail` when `config` is undefined; otherwise it returns results from all three runtime checks. Root, socket, parent-directory, mode, ownership, and connection failures produce `fail`.
- `warmPoolCheck` in `src/doctor/warm-pool-check.ts` returns only `pass` or `warn`; a throwing probe yields `warn`.
- `workspaceTraversableCheck` in `src/doctor/workspace-check.ts` returns `warn` when no root is configured and `fail` for a missing, uninspectable, symlinked, or non-directory root, or a directory mode without other-execute.

## Connections

- `src/doctor/host-checks.ts`, `src/doctor/muse-ssh-check.ts`, and `src/doctor/omp-plugin-check.ts` depend on host adapters, manifests, runtimes, and package version. The first also uses host presence; the latter two use helpers from `src/doctor/checks-host.ts`.
- `src/doctor/latency-slo-check.ts`, `src/doctor/multi-stack-check.ts`, and `src/doctor/quota-check.ts` use `withTimeout` from `src/core/timeout.ts`.
- `src/doctor/lease-check.ts` depends on policy validation and loading, lease-contract helpers, and `LeaseStore` from `src/session/lease.ts`.
- `src/doctor/multi-stack-check.ts` depends on filesystem canonicalization helpers and the default read timeout from `src/host/receipt.ts`.
- `src/doctor/quota-check.ts` depends on quota inventory and calculations, runtime configuration types, and functions from `src/doctor/event-spool-check.ts`, whose implementation was not given.
- `src/doctor/runtime-checks.ts` depends on runtime configuration, session-path environment types, TLS, and timeout dialing.
- `src/doctor/warm-pool-check.ts` depends on policy loading, warm-slot scanning, and `MAX_CONCURRENT_SESSIONS`.
- Several files import the `CheckResult` type from `src/doctor/checks.ts`; that file's implementation was not given.

## Review notes

- Check every status transition, especially changes that could turn a `warn`-only check in `src/doctor/latency-slo-check.ts` or `src/doctor/warm-pool-check.ts` into a `fail`.
- Check timeout defaults and injected seams in each options interface; several checks convert timeout or probe failure into different statuses.
- Check detail and fix interpolation: files differ in whether they interpolate host ids, counts, versions, session ids, error codes, modes, or, in `src/doctor/workspace-check.ts`, the configured root path.
- In `src/doctor/multi-stack-check.ts`, review `isRealmSocketName`, `keyOf`, socket-inode resolution, deleted-descriptor handling, and the directory-bridging limits in `groupStacks` together, since grouping determines the final verdict.
- In `src/doctor/runtime-checks.ts`, preserve the check order in `rootFinding` and the separate handling of `workspaceRoot` ownership and private-root mode `0700`.
- In `src/doctor/host-checks.ts`, review receipt listing, per-host error collection, drift classification, and live-session suffix construction together.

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
