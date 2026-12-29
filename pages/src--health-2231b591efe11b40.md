<!-- openwiki:v1 {"module":"src/health","sourcesHash":"9cb1d2011f4ab8089594f3c930f2d50f2db68e46ffad841aa2c524778f22e5c9","sourceSha":"7147ff8103ae34007b257efcf0b8c1abc8115544","sources":["src/health/digest.ts","src/health/drift-auth.ts","src/health/drift-observer.ts","src/health/drift-proposal.ts","src/health/drift-store.ts","src/health/drift.ts","src/health/heal-governor.ts","src/health/heal-receipt.ts","src/health/monitor.ts","src/health/sli-recorder.ts","src/health/slo.ts","src/health/toolchain-probe.ts"]} -->
# src/health

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module evaluates session health against SLOs, judges environment drift, bounds heal attempts, and persists drift reports.

## Interface

- `src/health/digest.ts` exports `domainDigest(domain, payload)` and `policyDigest(policy)`; `canonicalJson` is private. Used internally by `src/health/drift.ts`, `src/health/drift-proposal.ts`, and `src/health/heal-receipt.ts`.
- `src/health/slo.ts` exports `healthPolicyOf`, `evaluateHealth`, `healthSummaryOf`, and types `SliId`, `SliSamples`, `SliReading`, `HealthReport`, `HealthSummary`. `src/health/sli-recorder.ts` exports `SliRecorder` and `scopeMetrics(metrics, recorder, sessionId, nowMs)`, which wraps a `Metrics` object and records exec, status-latency, and recovery events.
- `src/health/heal-governor.ts` exports `HealGovernor` with `decide`, `commit`, `recordResult`, `escalate`, `reset`, `attemptsInWindow`, and `prune`. `src/health/heal-receipt.ts` exports `issueHealReceipt` and `verifyHealReceipt`.
- `src/health/drift.ts` exports `evaluateDrift`, `driftSummaryOf`, `isDriftReport`, `isDriftReportStale`, `DRIFT_UNAVAILABLE`, and drift types. `src/health/drift-observer.ts` exports `createDriftObserver`, `pinnedImageDigest`, `loadToolchainBaseline`, `ContainerObservation`, and `DriftObserver`. `src/health/toolchain-probe.ts` exports `createToolchainProber`.
- `src/health/drift-proposal.ts` exports `sessionProposalOf`, `evaluatePoolDrift`, `poolFindingKey`, and `poolProposalOf`. `src/health/drift-store.ts` exports `writeDriftReport`, `removeDriftReport`, `readDriftReport`, and `listDriftReports`. `src/health/drift-auth.ts` exports `signDriftDigest` and `driftSignatureHolds`.
- `src/health/monitor.ts` exports `startHealthMonitor(deps)`, returning `metricsOf`, `recordProbe`, `recordStart`, `recordWedge`, `recordBroker`, `summaryOf`, `evaluate`, `observeDrift`, `observeNow`, and `stop`.

## Contracts

- `canonicalJson` recurses arrays and objects, maps `undefined` to `"null"`, and otherwise uses `JSON.stringify`; `domainDigest` is SHA-256 hex over `canonicalJson({domain, payload})`.
- `evaluateDrift` always emits dimensions `image`, `toolchains`, `policy`, `hardening` in that order. `drifted` is true iff any dimension has status `drifted`; `unavailable` dimensions do not set it. Expected and actual values pass through `redactString` and are truncated to 512 characters. `isDriftReport` requires exactly 7 keys, 4 ordered dimensions, a `drifted` flag consistent with them, and a recomputed digest match.
- `evaluateHealth` filters samples to `atMs > nowMs - windowMs && atMs <​= nowMs`; ratio and latency indicators with fewer than 5 samples have burn rate 0, burn rates are capped at 1000, and verdict is `burning` at or above `burnThreshold`, `degraded` above 1, otherwise `healthy`. Count indicators (`recoveries`, `wedges`) burn at `count / max`, or 1000 when `max` is 0 and count is nonzero.
- `HealGovernor.decide` returns `attempt` only for a `burning` verdict when policy is enabled, not escalated, `burning >= sustainedEvaluations`, attempts in window are below `maxAttemptsPerWindow`, and cooldown has elapsed. `commit` appends an attempt and resets the sustained count; non-healthy results increment `failures` and escalate at `maxAttemptsPerWindow`.
- `driftSignatureHolds` returns `false` for signatures not matching `/^[0-9a-f]{128}$/` and for any exception while loading the key or verifying. `readDriftReport` returns `absent` only on `ENOENT`, `unreadable` on other read or parse errors, wrong shape, session mismatch, or failed signature. `evaluatePoolDrift` flags `malformed`, `image-changed`, or `expired` slots, sorted by slot id.
- `createToolchainProber` returns `undefined` when any declared name lacks a known command, when exec exits non-zero or lacks stdout, or when output does not contain exactly one `name=version` line per declared name; empty versions become `"missing"`.

## Connections

- Crypto and filesystem: `node:crypto`, `node:fs`, `node:path`, `node:url` in `src/health/digest.ts`, `src/health/drift-auth.ts`, `src/health/drift-observer.ts`, and `src/health/drift-store.ts`.
- Internal dependencies include `../contract/validate.js` types, `../core/errors.js`, `../core/timeout.js`, `../audit/anchor-key.js`, `../audit/redact.js`, `../fs/atomic-write.js`, `../fs/root.js`, `../runtime/hardening.js`, `../runtime/session-execution.js`, `../runtime/session-grants.js`, `../runtime/openshell.js`, and `../observe/metrics.js`.
- `src/health/monitor.ts` coordinates the other files in this module plus injected `Metrics`, `Logger`, audit, events, heal, sessions, and drift dependencies.

## Review notes

- Check any change to `canonicalJson`, domain strings, or digest inputs in `src/health/digest.ts`, `src/health/drift.ts`, and `src/health/heal-receipt.ts`, since digests are recomputed for comparison.
- Check window, cooldown, cap, and escalation transitions in `src/health/heal-governor.ts` together with the gating in `src/health/monitor.ts` (`unbound`, `connecting`, `stopping`, `operationInFlight`, never-active error sessions, and in-flight heals).
- Check the distinction between `drifted`, `unavailable`, and gone-container results across `src/health/drift.ts`, `src/health/drift-observer.ts`, and `src/health/monitor.ts`.
- Check that `src/health/drift-store.ts` still validates session binding and signature before returning `present`, and that `src/health/sli-recorder.ts` thinning in `thin` and `cap` preserves both burning and non-burning events.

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
