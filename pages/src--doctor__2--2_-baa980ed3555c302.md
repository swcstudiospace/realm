<!-- openwiki:v1 {"module":"src/doctor (2/2)","sourcesHash":"2913a136f04bf7c3a1e9b5535fcdec771fac81fef793e8d2b87eb44ad9261839","sourceSha":"73a621fadeff0ebe5400751212d5de90b78acb94","sources":["src/doctor/host-checks.ts","src/doctor/latency-slo-check.ts","src/doctor/lease-check.ts","src/doctor/multi-stack-check.ts","src/doctor/muse-ssh-check.ts","src/doctor/omp-plugin-check.ts","src/doctor/quota-check.ts","src/doctor/runtime-checks.ts","src/doctor/warm-pool-check.ts","src/doctor/workspace-check.ts"]} -->
# src/doctor (2/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides individual doctor checks that each probe one subsystem and return a pass, warn, or fail result with a detail and an optional fix.

## Interface

- `src/doctor/host-checks.ts` exports `HostPluginsCheckResult`, `HostPluginsCheckOptions`, and `hostPluginsCheck(options)`.
- `src/doctor/latency-slo-check.ts` exports `LatencyBudgetMs`, `DEFAULT_LATENCY_BUDGET_MS`, `LatencySummaryMs`, `LatencyBaseline`, `summarizeLatencies(samplesMs)`, `LatencySloCheckOptions`, and `latencySloCheck(options)`; it returns the `CheckResult` type imported from `src/doctor/checks.ts`.
- `src/doctor/lease-check.ts` exports only `leaseCheck(options)`; its result and options interfaces are file-local.
- `src/doctor/multi-stack-check.ts` exports `MultiStackObservation`, `MultiStackReading`, `MultiStackProbe`, `MultiStackCheckResult`, `MultiStackCheckOptions`, and `multiStackCheck(options?)`.
- `src/doctor/muse-ssh-check.ts` exports `MuseSshReading`, `MuseSshProbe`, `MuseSshCheckOptions`, and `museSshCheck(options)`, returning `CheckResult`.
- `src/doctor/omp-plugin-check.ts` exports `OmpPluginCheckOptions`, `OmpPluginTarget`, `OmpPluginReading`, `OmpPluginProbe`, `MIN_OMP_VERSION`, and `ompPluginCheck(options)`, returning `CheckResult`.
- `src/doctor/quota-check.ts` exports `QuotaCheckOptions` and `quotaCheck(options)`, returning `CheckResult`.
- `src/doctor/runtime-checks.ts` exports `RuntimeCheckId`, `RuntimeCheckStatus`, `RuntimeCheckResult`, `PathStats`, `PathReading`, `RuntimeCheckOptions`, `defaultConnectGateway`, `runtimeRootsCheck`, `driverSocketCheck`, `defaultConnectDriver`, `gatewayCheck`, and `runtimeChecks(options)`.
- `src/doctor/warm-pool-check.ts` exports `WarmPoolProbe`, `WarmPoolCheckOptions`, and `warmPoolCheck(options)`; `WarmPoolReading` is file-local.
- `src/doctor/workspace-check.ts` exports `WorkspaceCheckOptions` and `workspaceTraversableCheck(options)`, returning `CheckResult`.

No caller is shown in the given source except type imports; composition by a caller is not described here.

## Contracts

- `hostPluginsCheck` in `src/doctor/host-checks.ts`: listing failures return `fail` with an error code; per-host adapter failures are collected and return `fail` after the loop. Absent hosts directory or no receipts returns `pass`, upgraded to `warn` when presence markers are unreadable. Drift returns `warn`; otherwise installed hosts return `pass`, or `warn` for unreadable markers. Live-session counts for otherwise undescribed hosts are appended to details.
- `summarizeLatencies` in `src/doctor/latency-slo-check.ts` sorts a copy and uses nearest-rank p50/p95; empty input returns zero count and zero percentiles. `latencySloCheck` returns only `warn` or `pass` in the shown code: unreadable/timed-out or missing baselines warn, both p95 values at or under budget pass, otherwise warn with `over budget`. Budget defaults to `DEFAULT_LATENCY_BUDGET_MS` unless the baseline carries `budgetMs`; baseline shape requires `version: 1`, string timestamps/versions, and numeric summaries.
- `leaseCheck` in `src/doctor/lease-check.ts` is synchronous. Policy-load failure warns without evaluating leases; `mode: "off"` passes. Store-list failure or unreadable records fail; fenced, overdue, or truncated listings warn; otherwise pass. Overdue means `held` and heartbeat age exceeding `policy.wedgeAfterMs`, using `store.nowMsFor(lease)`.
- `multiStackCheck` in `src/doctor/multi-stack-check.ts`: probe errors or timeouts return `fail` with a catalogue code. Zero or one grouped stack passes; multiple stacks fail when any owner has at least two, otherwise warn. The default probe scans numeric `/proc` entries, selects stack processes by command line, groups by store/socket descriptor keys plus a restricted directory bridge, and falls back to a per-process key when no descriptor key is readable. Deleted targets, duplicate socket inodes, namespace mismatches, and descriptor re-reads are handled by discarding or rescoping keys in the shown logic.
- `museSshCheck` in `src/doctor/muse-ssh-check.ts`: probe failure fails; not installed warns; unreadable markers warn before the active test; installed with no live-derived active status warns; only active passes.
- `ompPluginCheck` in `src/doctor/omp-plugin-check.ts` applies checks in order: probe failure fails; not installed warns; unreadable version fails; unparseable or below `MIN_OMP_VERSION` (`18.12.6`) fails; missing target fails; unreadable target fails; unreadable markers warn; zero live sessions warns; major version above the file-local verified major warns; otherwise pass.
- `quotaCheck` in `src/doctor/quota-check.ts` merges `quotaUsageCheck` with `eventSpoolFinding` via `withEventSpoolFinding`. Inventory timeout/failure warns. A quota breach or state total at cap fails, keeping only the first breach advice; near-cap use at 0.8 fraction, checkpoint-count near-cap, or projection within 30 days warns; otherwise pass.
- `runtimeChecks` in `src/doctor/runtime-checks.ts`: missing config returns a single `runtime-roots` fail. With config it returns roots, driver-socket, then gateway results. Roots report at most one finding per root in unset, relative, absent, unreadable, symlink, non-directory, then ownership/mode order; workspace has no mode requirement in the shown code, private roots require mode `0700`, omitted private roots warn. Driver socket requires absolute env path, socket type, mode `0600`, parent directory mode `0700`, and a successful connect. Gateway requires endpoint and CA env values and a successful injected connect.
- `warmPoolCheck` in `src/doctor/warm-pool-check.ts` is synchronous and warn/pass only in the shown paths: probe exceptions warn; size 0 passes only with no slot files, otherwise warns; malformed or expired slots warn; enabled with zero valid slots warns; any positive valid count passes, even below the wanted bound.
- `workspaceTraversableCheck` in `src/doctor/workspace-check.ts`: no root warns; missing root, non-ENOENT inspection error, symlink, or non-directory fails; pass requires the other-execute bit, failure otherwise. Its detail includes the configured root path, unlike the count-only details in several other files.

## Connections

- Shared: `src/doctor/host-checks.ts`, `src/doctor/latency-slo-check.ts`, `src/doctor/muse-ssh-check.ts`, `src/doctor/omp-plugin-check.ts`, and `src/doctor/quota-check.ts` use `withTimeout` from `src/core/timeout.ts`; `src/doctor/runtime-checks.ts` uses `dialWithin` from the same module.
- Host adapters: `src/doctor/host-checks.ts`, `src/doctor/muse-ssh-check.ts`, and `src/doctor/omp-plugin-check.ts` use `createHostAdapter`, `defaultManifestFor`, `HOST_RUNTIMES`, and `packageVersion`; presence helpers come from `src/host/presence.ts` or `src/doctor/checks-host.ts` as imported.
- Policy/leases: `src/doctor/lease-check.ts` depends on `src/contract/validate.ts`, `src/core/lease-contract.ts`, `src/core/policy.ts`, and `src/session/lease.ts`; `src/doctor/warm-pool-check.ts` depends on `src/core/policy.ts`, `src/session/warm-pool.ts`, and `MAX_CONCURRENT_SESSIONS`.
- Other dependencies: `src/doctor/quota-check.ts` uses `src/quotas/inventory.ts`, `src/quotas/quotas.ts`, and `src/doctor/event-spool-check.ts`; `src/doctor/runtime-checks.ts` uses `src/runtime/config.ts` and Node `fs`, `net`, `tls`, and `path`. Internals of those imported modules are not shown.

## Review notes

- Check result precedence when editing: unreadable markers beat active/pass states in `src/doctor/muse-ssh-check.ts` and affect pass in `src/doctor/host-checks.ts`; in `src/doctor/omp-plugin-check.ts`, version and target failures precede marker and live-session warnings.
- Verify timeout seams and injected fakes keep the same bounds: probe-level versus per-read timeouts differ across files.
- In `src/doctor/multi-stack-check.ts`, grouping is security-sensitive: changes to key derivation, `/proc/net/unix` parsing, deleted-descriptor identity, or directory bridging can merge distinct stacks or split one stack.
- In `src/doctor/runtime-checks.ts` and `src/doctor/workspace-check.ts`, confirm symlink handling uses lstat-style inspection rather than following links, and that mode/ownership checks target only the intended directory.
- Confirm details still expose only what each file's code constructs: several include counts, versions, session ids, modes, or the workspace path; fixes embed commands and instructions.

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
