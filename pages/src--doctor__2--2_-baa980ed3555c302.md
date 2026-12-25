<!-- openwiki:v1 {"module":"src/doctor (2/2)","sourcesHash":"be87153a827b726a32fa6673fd6c649a1a5884172fb32ab91b4a5c8e01c50569","sourceSha":"570e930baf268ec118ae669e0c5dd266141f9aec","sources":["src/doctor/host-checks.ts","src/doctor/latency-slo-check.ts","src/doctor/lease-check.ts","src/doctor/multi-stack-check.ts","src/doctor/muse-ssh-check.ts","src/doctor/omp-plugin-check.ts","src/doctor/quota-check.ts","src/doctor/runtime-checks.ts","src/doctor/warm-pool-check.ts","src/doctor/workspace-check.ts"]} -->
# src/doctor (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase implements individual doctor checks that each return a structured pass, warn, or fail result for a specific subsystem under `src/doctor`.

## Interface

- `src/doctor/host-checks.ts` exports `HostPluginsCheckResult`, `HostPluginsCheckOptions`, and `hostPluginsCheck(options)`.
- `src/doctor/latency-slo-check.ts` exports `LatencyBudgetMs`, `DEFAULT_LATENCY_BUDGET_MS`, `LatencySummaryMs`, `LatencyBaseline`, `summarizeLatencies(samplesMs)`, `LatencySloCheckOptions`, and `latencySloCheck(options)`.
- `src/doctor/lease-check.ts` exports only `leaseCheck(options)`; its result and options interfaces are not exported.
- `src/doctor/multi-stack-check.ts` exports `MultiStackObservation`, `MultiStackReading`, `MultiStackProbe`, `MultiStackCheckResult`, `MultiStackCheckOptions`, and `multiStackCheck(options?)`.
- `src/doctor/muse-ssh-check.ts` exports `MuseSshReading`, `MuseSshProbe`, `MuseSshCheckOptions`, and `museSshCheck(options)`.
- `src/doctor/omp-plugin-check.ts` exports `OmpPluginCheckOptions`, `OmpPluginTarget`, `OmpPluginReading`, `OmpPluginProbe`, `MIN_OMP_VERSION`, and `ompPluginCheck(options)`.
- `src/doctor/quota-check.ts` exports `QuotaCheckOptions` and `quotaCheck(options)`.
- `src/doctor/runtime-checks.ts` exports `RuntimeCheckId`, `RuntimeCheckStatus`, `RuntimeCheckResult`, `PathStats`, `PathReading`, `RuntimeCheckOptions`, `defaultConnectGateway`, `runtimeRootsCheck`, `driverSocketCheck`, `defaultConnectDriver`, `gatewayCheck`, and `runtimeChecks(options)`.
- `src/doctor/warm-pool-check.ts` exports `WarmPoolProbe`, `WarmPoolCheckOptions`, and `warmPoolCheck(options)`; its reading interface is not exported.
- `src/doctor/workspace-check.ts` exports `WorkspaceCheckOptions` and `workspaceTraversableCheck(options)`.
- No external caller is shown in the given source; internal calls shown include `quotaCheck` calling `quotaUsageCheck`, `runtimeChecks` calling `runtimeRootsCheck`, `driverSocketCheck`, and `gatewayCheck`, and default probes calling host adapters and presence readers.

## Contracts

- Every check returns an object with `id`, `status`, `detail`, and `fix`, where `fix` is `null` on pass in the shown code paths.
- `hostPluginsCheck` in `src/doctor/host-checks.ts` converts directory-listing and per-host failures into `fail` results, drift into `warn`, and unreadable presence markers into `warn`; absent hosts directory yields pass or warn depending on markers.
- `latencySloCheck` in `src/doctor/latency-slo-check.ts` returns only `pass` or `warn` in shown paths; unreadable, missing, invalid, or timed-out baselines become `warn`, and over-budget p95 values become `warn` with `; over budget` appended. `summarizeLatencies` returns zeroed values for empty input and does not mutate input order.
- `leaseCheck` in `src/doctor/lease-check.ts` is synchronous; policy load failure becomes `warn`, unreadable store or unreadable records become `fail`, fenced, overdue, or truncated listings become `warn`, and mode `off` becomes `pass` without reading the store.
- `multiStackCheck` in `src/doctor/multi-stack-check.ts` returns `fail` when the probe throws or times out, `fail` when at least two stacks share one owner uid, `warn` for multiple stacks across distinct owners, and `pass` for zero or one stack.
- `museSshCheck` in `src/doctor/muse-ssh-check.ts` returns `fail` on probe error, `warn` when not installed, when markers are unreadable, or when installed with no live session, and `pass` only when installed, readable, and active.
- `ompPluginCheck` in `src/doctor/omp-plugin-check.ts` returns `fail` on probe error, unreadable version, version below `MIN_OMP_VERSION`, or missing or unreadable target; `warn` for not installed, unreadable markers, no live sessions, or major version above the verified constant; otherwise `pass`.
- `quotaCheck` in `src/doctor/quota-check.ts` returns `warn` when inventory reading fails, `fail` when any shown quota breach is recorded, `warn` at or above 0.8 of a cap or projected exhaustion within 30 days, and otherwise `pass`; it then wraps the result with `withEventSpoolFinding`.
- `runtimeChecks` in `src/doctor/runtime-checks.ts` returns a single `fail` item when `config` is undefined, otherwise three items; `runtimeRootsCheck` reports at most one finding per root in unset, relative, absent, unreadable, symlink, non-directory, owner, then mode order. `driverSocketCheck` and `gatewayCheck` convert connection failures into `fail` results with catalogue codes.
- `warmPoolCheck` in `src/doctor/warm-pool-check.ts` catches probe errors as `warn` and returns only `pass` or `warn` in shown paths.
- `workspaceTraversableCheck` in `src/doctor/workspace-check.ts` returns `warn` when no root is configured, `fail` for missing, unreadable, symlinked, non-directory, or non-other-executable roots, and `pass` only when the other-execute bit is set.

## Connections

- Shared doctor types come from `src/doctor/checks.ts` in `src/doctor/latency-slo-check.ts`, `src/doctor/muse-ssh-check.ts`, `src/doctor/omp-plugin-check.ts`, `src/doctor/quota-check.ts`, `src/doctor/warm-pool-check.ts`, and `src/doctor/workspace-check.ts`.
- Host-related checks depend on `../host/adapter.js`, `../host/manifest.js`, `../host/runtimes.js`, `../host/types.js`, `../host/presence.js`, `../host/receipt.js`, and `../core/package-version.js`; `src/doctor/muse-ssh-check.ts` and `src/doctor/omp-plugin-check.ts` also depend on `src/doctor/checks-host.ts`.
- Core dependencies include `../core/errors.js`, `../core/timeout.js`, `../core/policy.js`, `../core/lease-contract.js`, and `../contract/validate.js` across the shown files.
- Domain dependencies include `../session/lease.js` in `src/doctor/lease-check.ts`, `../session/warm-pool.js` and `../runtime/hardening.js` in `src/doctor/warm-pool-check.ts`, `../quotas/inventory.js` and `../quotas/quotas.js` plus `src/doctor/event-spool-check.ts` in `src/doctor/quota-check.ts`, and `../runtime/config.js` in `src/doctor/runtime-checks.ts` and `src/doctor/workspace-check.ts`.
- Filesystem and process access uses `node:fs`, `node:fs/promises`, `node:path`, `node:tls`, and `../fs/canonicalize.js` in the shown files.

## Review notes

- Check that any new branch preserves the shown `status` mapping and still returns a result instead of throwing, especially around timeouts via `withTimeout` and catalogue-code conversion.
- Check that `detail` and `fix` strings do not gain new identifiers beyond what the shown code already emits; most shown details use ids, counts, versions, modes, or sizes, while `src/doctor/workspace-check.ts` and parts of `src/doctor/runtime-checks.ts` include configured paths or root keys.
- Check test seams remain optional and defaults unchanged: `readDir`, `readFile`, `readLink`, `statOwner`, `probe`, `probeMuseSsh`, `probeOmpPlugin`, `inventory`, `readBaseline`, `isProcessAlive`, `stat`, `connectGateway`, and `connectDriver`.
- Check timeout defaults and bounds when touching reads, probes, or version commands, and check ordering when multiple findings compete, notably first-failure precedence in `src/doctor/quota-check.ts` and first-finding precedence in `src/doctor/runtime-checks.ts`.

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
