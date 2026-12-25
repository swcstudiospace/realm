<!-- openwiki:v1 {"module":"src/daemon (5/5)","sourcesHash":"12f4fd53133e31e1004450d5463f8c915c658ed2560320f58db216c4188d06ef","sourceSha":"4548e97512c28b602bb631fa32869ff9ffa25585","sources":["src/daemon/warm-pool-host.ts"]} -->
# src/daemon (5/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module wires the warm sandbox pool to audit, metrics, logging, and capacity inputs in `src/daemon/warm-pool-host.ts`.

## Interface

- `warmPoolPolicyOf(policy)` in `src/daemon/warm-pool-host.ts` returns `policy.warmPool`, or `{ size: 0, maxAgeMs: 300_000 }` when that property is absent. It is passed internally as the `policy` callback to `WarmPool`.
- `DaemonWarmPoolOptions` requires `stateDir`, `image`, `policy`, `maxSessions`, `committed()`, `probe()`, `now()`, `metrics`, and `logger`; `newSlotId`, `sleep`, and `timer` are optional.
- `createDaemonWarmPool(options)` constructs a `WarmPool` and returns an unexported `DaemonWarmPool` shape: `pool`, `slotIds()`, `claimFor(sessionId)`, and `evictFor(sessionId)`.
- `claimFor` delegates to `pool.claim(...)` and returns its `WarmClaim | undefined` unchanged. `evictFor` delegates to `pool.evictOne(...)` and returns whether the result was not `undefined`. No external callers are shown in the given source.

## Contracts

- Optional `newSlotId`, `sleep`, and `timer` are forwarded to `WarmPool` only when not `undefined`; otherwise those keys are omitted from the constructor argument.
- A successful claim or eviction schedules exactly one deferred `pool.kick()` via `setImmediate`; an unsuccessful claim or eviction schedules none.
- Audit hooks regenerate the correlation id on each `begin()` call, then write an `admission` line with `outcome: "ok"`; `end()` writes a `result` line with the caller-supplied outcome and the current correlation id. The hook receives a slot id in `end()` but discards it.
- The event observer maps each shown `WarmPoolEvent.kind` to metric and log calls: `fill`, `fill-failure`, `claim`, and `evict` each record one metric; `adopt` records both `adopted` and `reaped`; `cleanup-failed` logs a warning and records no metric. There is no default branch in the switch.
- The file contains no `try`/`catch`, so exceptions from `WarmPool`, `appendAudit`, metrics, or logger calls propagate to the caller of the function that triggered them.

## Connections

- `src/daemon/warm-pool-host.ts` imports `appendAudit` from `../audit/log.js`, `newCorrelationId` from `../observe/ids.js`, and `WarmPool` plus its hook, claim, event, and timer types from `../session/warm-pool.js`.
- It uses only types from `../contract/validate.js` (`Policy`, `WarmPoolPolicy`), `../core/errors.js` (`ErrorCode`), `../observe/logger.js` (`Logger`), and `../observe/metrics.js` (`Metrics`).
- `probe`, `committed`, and `now` are passed through to `WarmPool` without transformation in this file.

## Review notes

- Check that any new `WarmPoolEvent` kind gets an observer case, since unhandled kinds fall through silently here.
- Check correlation pairing when changing `auditHooks`: `begin` reassigns the id before writing, and `end` relies on that shared variable rather than a parameter.
- Check the audit target when changing `claimFor` or `evictFor`: the `sessionId` argument, not a slot-derived id, selects the audit file via `appendAudit(stateDir, { sessionId, ... })`.
- Check the fallback in `warmPoolPolicyOf` and the conditional spreads for optional dependencies, since both change `WarmPool` construction without any validation in this file.
- Check that `cleanup-failed` intentionally has no metric if metric coverage changes.

<!-- openwiki:generated -->

## Files

- `src/daemon/warm-pool-host.ts`
