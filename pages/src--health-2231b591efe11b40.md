<!-- openwiki:v1 {"module":"src/health","sourcesHash":"5730813d9d01e29b0dd803c1378a71485dfb8f2cda2857a4f74a703c8351024f","sourceSha":"58247bcf2a2bcfb4386a1b17a9251a3778df4522","sources":["src/health/digest.ts","src/health/drift-auth.ts","src/health/drift-observer.ts","src/health/drift-proposal.ts","src/health/drift-store.ts","src/health/drift.ts","src/health/heal-governor.ts","src/health/heal-receipt.ts","src/health/monitor.ts","src/health/sli-recorder.ts","src/health/slo.ts","src/health/toolchain-probe.ts"]} -->
# src/health

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module evaluates sandbox health from SLI samples and drift observations, bounds monitor-triggered healing, and produces signed, digested reports and receipts.

## Interface

- `src/health/digest.ts` exports `domainDigest(domain, payload)` and `policyDigest(policy)`; the latter is called with a `Policy` and the former by `src/health/drift.ts`, `src/health/drift-proposal.ts`, and `src/health/heal-receipt.ts` in the supplied code.
- `src/health/drift.ts` exports `DRIFT_UNAVAILABLE`, `DriftDimensionId`, `DriftStatus`, `DriftDimension`, `DriftReport`, `DriftBaseline`, `ToolchainProbeResult`, `DriftSummary`, `isDriftReportStale(report, nowMs)`, `evaluateDrift(...)`, `driftSummaryOf(report)`, and `isDriftReport(value)`. `DriftObservation` is not exported.
- `src/health/drift-observer.ts` exports `pinnedImageDigest(image)`, `loadToolchainBaseline(path?)`, `ContainerObservation`, and `createDriftObserver(deps)` returning `{ observe }`.
- `src/health/drift-auth.ts` exports `signDriftDigest(stateDir, digest)` and `driftSignatureHolds(stateDir, digest, signature)`, used by `src/health/drift-store.ts`.
- `src/health/drift-store.ts` exports `DriftReading`, `writeDriftReport(stateDir, report)`, `removeDriftReport(stateDir, sessionId)`, `readDriftReport(stateDir, sessionId)`, and `listDriftReports(stateDir)`.
- `src/health/drift-proposal.ts` exports `ReprovisionProposal`, `sessionProposalOf(report, started)`, `PoolFindingReason`, `PoolFinding`, `PoolScan`, `evaluatePoolDrift(scan, image, nowMs, maxAgeMs)`, `poolFindingKey(finding)`, and `poolProposalOf(findings)`.
- `src/health/slo.ts` exports `SliId`, `healthPolicyOf(policy)`, `StatusSample`, `OutcomeSample`, `SliSamples`, `SliReading`, `HealthReport`, `HealthSummary`, `evaluateHealth(samples, policy, nowMs, wallMs?)`, and `healthSummaryOf(report)`.
- `src/health/sli-recorder.ts` exports `SliRecorderOptions`, `SliRecorder` with recording, `samplesOf`, `prune`, and `sessionIds` methods, and `scopeMetrics(metrics, recorder, sessionId, nowMs)`.
- `src/health/heal-governor.ts` exports `HealSkipReason`, `HealWaitReason`, `HealDecision`, and `HealGovernor` with `decide`, `commit`, `recordResult`, `escalate`, `reset`, `attemptsInWindow`, and `prune`.
- `src/health/heal-receipt.ts` exports `HealReceipt`, `issueHealReceipt(input)`, and `verifyHealReceipt(receipt)`.
- `src/health/monitor.ts` exports `HealAttemptResult`, `HealthMonitorDeps`, `HealthMonitor`, and `startHealthMonitor(deps)`, whose timers call `evaluate` and `observeDrift`; `observeNow(sessionId)` is also exposed.
- `src/health/toolchain-probe.ts` exports `ToolchainProberOptions` and `createToolchainProber(options)` returning an async per-session function.

## Contracts

- `canonicalJson` in `src/health/digest.ts` serialises arrays element-wise, objects by iterating the key list computed in that function, `undefined` as `null`, and other values with `JSON.stringify`; `domainDigest` hashes `canonicalJson({ domain, payload })` with SHA-256.
- In `src/health/drift.ts`, `evaluateDrift` always emits dimensions in the order `image`, `toolchains`, `policy`, `hardening`; `drifted` is true exactly when some dimension has status `drifted`, and `unavailable` dimensions do not set it. Expected and actual strings pass through `redactString` and are truncated to 512 characters. `isDriftReport` requires exactly seven keys, schema `1`, four ordered valid dimensions, agreement between `drifted` and the dimensions, and a recomputed digest match.
- `isDriftReportStale` returns true for an unparsable `at` or when `nowMs - at > 3 * intervalMs`.
- In `src/health/drift-auth.ts`, signatures must match `/^[0-9a-f]{128}$/`; `driftSignatureHolds` returns `false` for a non-matching signature and for any error thrown while loading or verifying. `signDriftDigest` propagates errors from key loading.
- In `src/health/drift-store.ts`, invalid session ids throw `SCHEMA_INVALID` via `fileNameOf`; `readDriftReport` returns `absent` only for `ENOENT`, otherwise `unreadable` for read, parse, shape, session-binding, or signature failures. `writeDriftReport` throws on failure and signs `report.digest` before writing.
- In `src/health/heal-governor.ts`, `decide` resets the burning counter on any non-`burning` verdict and clears failures and escalation only on `healthy`; disabled, escalated, insufficient sustained evaluations, window cap, and cooldown each prevent `attempt`. `commit` appends the attempt time and resets the burning counter. `recordResult` latches escalation when consecutive failures reach `maxAttemptsPerWindow`; `prune` deletes budgets with no in-window attempts and no burning run.
- In `src/health/slo.ts`, indicators with fewer than five in-window samples have burn rate `0`, except count indicators, which use `count / max` or the cap `1000` when `max` is `0`; verdict is `burning` at or above `burnThreshold`, `degraded` above `1`, otherwise `healthy`.
- In `src/health/monitor.ts`, `evaluate` and `observeDrift` return early while already running or while stopping; a failed drift observation is substituted with an `unobserved` observation, and a failed heal audit admission returns before `commit` and before calling `heal`.

## Connections

- `src/health/digest.ts` depends on `node:crypto` and the `Policy` type from `src/contract/validate.ts` by its repository-relative import `../contract/validate.js`.
- `src/health/drift.ts` depends on `redactString` from `../audit/redact.js` and on `src/health/digest.ts`.
- `src/health/drift-observer.ts` depends on `node:fs`, `node:path`, `node:url`, `makeRealmError`, `withTimeout`, `sandboxBindingOf`, `digestOf` and `HardeningBinding`, `LibpodInspect`, `realmSandboxName`, and `conformanceFailures` with its associated types.
- `src/health/drift-store.ts` depends on `node:fs`, `node:path`, `atomicWriteFile` and `observeSha256`, `bindRoot`, `isSessionId`, and `src/health/drift-auth.ts`.
- `src/health/monitor.ts` depends on audit, policy, error, state, event, timeout, logger, id, and metrics types, plus `src/health/drift.ts`, `src/health/drift-proposal.ts`, `src/health/drift-store.ts`, `src/health/heal-governor.ts`, `src/health/heal-receipt.ts`, `src/health/sli-recorder.ts`, and `src/health/slo.ts`.
- `src/health/toolchain-probe.ts` depends on `RealmError`, `OpenShellRunner`, and `runSandboxExec`.

## Review notes

- Check any change to `canonicalJson`, domain strings, or report and receipt field sets against existing stored digests and signatures, because `isDriftReport`, `verifyHealReceipt`, and `driftSignatureHolds` recompute over the supplied fields.
- Check changes to dimension order, `DRIFT_UNAVAILABLE` handling, toolchain label parsing, and probe parsing, because `evaluateDrift` distinguishes missing values, unparsable labels, probe output, and unobserved containers.
- Check changes to window boundaries, `MIN_SLI_SAMPLES`, burn-rate rounding and capping, recorder thinning, governor pruning, and monitor overlap guards, because they alter which evaluations count and when healing is attempted.
- Check changes to file modes, directory creation, atomic write arguments, session-id validation, and signature verification in `src/health/drift-store.ts` and `src/health/drift-auth.ts`, because readers treat non-verifying or malformed files as `unreadable`.

<!-- openwiki:generated -->

## Files

- `src/health/digest.ts`
- `src/health/drift-auth.ts`
- `src/health/drift-observer.ts`
- `src/health/drift-proposal.ts`
- `src/health/drift-store.ts`
- `src/health/drift.ts`
- `src/health/heal-governor.ts`
- `src/health/heal-receipt.ts`
- `src/health/monitor.ts`
- `src/health/sli-recorder.ts`
- `src/health/slo.ts`
- `src/health/toolchain-probe.ts`
