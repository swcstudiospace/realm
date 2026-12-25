<!-- openwiki:v1 {"module":"src/health","sourcesHash":"3cdb77472c8f0184a3e8025848f41804a36507986d23d724ddb7b8a76469bfa8","sourceSha":"21168a1ef876ead69cce7ae8c64d695986cf5461","sources":["src/health/digest.ts","src/health/drift-auth.ts","src/health/drift-observer.ts","src/health/drift-proposal.ts","src/health/drift-store.ts","src/health/drift.ts","src/health/heal-governor.ts","src/health/heal-receipt.ts","src/health/monitor.ts","src/health/sli-recorder.ts","src/health/slo.ts","src/health/toolchain-probe.ts"]} -->
# src/health

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module evaluates sandbox health, detects environment drift from a declared baseline, bounds self-healing attempts, and persists signed drift reports for later reading.

### Interface

- `src/health/digest.ts` exports `domainDigest(domain, payload)` and `policyDigest(policy)`; `src/health/drift.ts`, `src/health/drift-proposal.ts`, and `src/health/heal-receipt.ts` call `domainDigest`.
- `src/health/drift.ts` exports `evaluateDrift`, `isDriftReport`, `isDriftReportStale`, `driftSummaryOf`, `DRIFT_UNAVAILABLE`, and the `DriftReport`, `DriftBaseline`, `DriftDimension`, and `ToolchainProbeResult` types.
- `src/health/drift-observer.ts` exports `createDriftObserver`, `pinnedImageDigest`, and `loadToolchainBaseline`. `src/health/toolchain-probe.ts` exports `createToolchainProber`.
- `src/health/drift-proposal.ts` exports `sessionProposalOf`, `evaluatePoolDrift`, `poolFindingKey`, and `poolProposalOf`.
- `src/health/drift-store.ts` exports `writeDriftReport`, `removeDriftReport`, `readDriftReport`, and `listDriftReports`. `src/health/drift-auth.ts` exports `signDriftDigest` and `driftSignatureHolds`, used only by `src/health/drift-store.ts` in the given source.
- `src/health/slo.ts` exports `evaluateHealth`, `healthPolicyOf`, and `healthSummaryOf`. `src/health/sli-recorder.ts` exports `SliRecorder` and `scopeMetrics`.
- `src/health/heal-governor.ts` exports `HealGovernor` with `decide`, `commit`, `recordResult`, `escalate`, `reset`, `attemptsInWindow`, and `prune`. `src/health/heal-receipt.ts` exports `issueHealReceipt` and `verifyHealReceipt`.
- `src/health/monitor.ts` exports `startHealthMonitor`, returning `metricsOf`, `recordProbe`, `recordStart`, `recordWedge`, `recordBroker`, `summaryOf`, `evaluate`, `observeDrift`, `observeNow`, and `stop`.

### Contracts

- `canonicalJson` in `src/health/digest.ts` maps `undefined` to `"null"`, recurses into arrays and objects, and otherwise uses `JSON.stringify`; `domainDigest` returns a sha256 hex digest over `canonicalJson({domain, payload})`.
- `evaluateDrift` in `src/health/drift.ts` always emits dimensions in the order `image`, `toolchains`, `policy`, `hardening`, sets `drifted` only when some dimension has status `"drifted"`, and passes expected and actual values through `redactString` truncated to 512 characters. `isDriftReport` requires exactly seven keys, four dimensions in that order, a `drifted` flag agreeing with the dimensions, and a recomputing digest.
- In `src/health/drift.ts`, an unobserved container yields `"unavailable"` dimensions for `image`, `toolchains`, and `hardening` but not for `policy`; an undefined baseline toolchain map yields a `"drifted"` toolchains dimension. `isDriftReportStale` returns true for an unparsable `at` or when `nowMs - at > 3 * intervalMs`.
- `evaluateHealth` in `src/health/slo.ts` filters samples to `(nowMs - windowMs, nowMs]`, gives ratio and latency indicators a burn rate of 0 below 5 samples, caps burn rates at 1000, and maps the worst burn rate to `healthy`, `degraded`, or `burning` at the policy `burnThreshold`.
- `HealGovernor.decide` in `src/health/heal-governor.ts` returns `"attempt"` only for a `burning` verdict when the policy is enabled, the session is not escalated, the sustained count is met, the window cap is not reached, and the cooldown has elapsed. `commit`, not `decide`, appends an attempt timestamp.
- `readDriftReport` in `src/health/drift-store.ts` returns `"absent"` only on `ENOENT`, `"unreadable"` for other read or parse failures, a wrong shape, a mismatched `sessionId`, or a non-verifying signature, and `"present"` otherwise. `driftSignatureHolds` in `src/health/drift-auth.ts` returns false for a signature not matching `/^[0-9a-f]{128}$/` and for any error thrown while loading the key.
- `pinnedImageDigest` and `loadToolchainBaseline` in `src/health/drift-observer.ts` throw `SCHEMA_INVALID` on a digest-less image reference, an unreadable file, or malformed JSON content. `createToolchainProber` in `src/health/toolchain-probe.ts` resolves `undefined` for an unknown toolchain name, a non-zero exit, missing stdout, or a `REALM_NOT_ACTIVE`/`TOOL_TIMEOUT` `RealmError`, and rethrows other errors.

### Connections

- `src/health/digest.ts` depends on `node:crypto` and the `Policy` type from `src/contract/validate.js`. `src/health/drift-auth.ts` depends on `node:crypto`, `node:buffer`, and `src/audit/anchor-key.js`.
- `src/health/drift-observer.ts` depends on `node:fs`, `node:path`, `node:url`, `src/core/errors.js`, `src/core/timeout.js`, `src/runtime/driver/sandbox-binding.js`, `src/runtime/hardening.js`, `src/runtime/libpod-client.js`, `src/runtime/openshell.js`, and `src/runtime/session-execution.js`, and narrows its libpod dependency to `info` and `inspectContainer`.
- `src/health/drift-store.ts` depends on `node:fs`, `node:path`, `src/fs/atomic-write.js`, `src/fs/root.js`, and `src/session/paths.js`. `src/health/drift.ts` depends on `src/audit/redact.js`.
- `src/health/monitor.ts` takes its policy, metrics, logger, clocks, session list, heal function, audit function, and optional drift sentinel and event emitter as injected dependencies. `src/health/toolchain-probe.ts` depends on `src/runtime/openshell.js` and `src/runtime/session-execution.js`.

### Review notes

- Check any change to `canonicalJson`, the domain strings `"realm.policy.v1"`, `"realm.drift.v1"`, `"realm.drift.proposal.v1"`, and `"realm.health.heal-receipt.v1"`, or the signature domain in `src/health/drift-auth.ts`, since digests and signatures recorded earlier are compared against newly computed values.
- Check dimension order and status handling in `src/health/drift.ts`, because `isDriftReport` and `driftedIds` in `src/health/monitor.ts` both rely on them.
- Check monotonic-clock use in `src/health/monitor.ts`, `src/health/heal-governor.ts`, and `src/health/sli-recorder.ts`, and window filtering in `src/health/slo.ts`, since a clock or boundary change alters burn rates and heal budgets.
- Check `thin` and `cap` in `src/health/sli-recorder.ts` when changing event bounds, and the guarded branches in `evaluateSession` in `src/health/monitor.ts` (state, `operationInFlight`, `reachedActive`, `healing`, and audit admission) before any heal is attempted.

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
