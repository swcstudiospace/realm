<!-- openwiki:v1 {"module":"src/daemon (6/6)","sourcesHash":"b193df32855a8e778bc73fa86e9508a543f71c5d022eadaa16d2bde277ab7c5b","sourceSha":"73a621fadeff0ebe5400751212d5de90b78acb94","sources":["src/daemon/sweep-roots.ts","src/daemon/switch-receipt.ts","src/daemon/teardown.ts","src/daemon/tool-log.ts","src/daemon/warm-pool-host.ts"]} -->
# src/daemon (6/6)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/daemon` provides startup sweep-root selection, binding-receipt checking for phase switches, bounded session teardown, tool-result logging, and warm-pool wiring.

## Interface

- `src/daemon/sweep-roots.ts` exports `sweepRootsOf(workspaceRoots, stateDir, deviceOf?, includeStateRoots?)`, `tryCanonical(candidate)`, and `SweepRoots` (`roots`, `failureCodes`, `failureByRoot`). No external caller is shown in the given sources.
- `src/daemon/switch-receipt.ts` exports `SwitchReceiptCheck` and `switchReceiptCheckFor(policy, stateDir, registry, now?, authority?)`, returning a checker or `undefined`.
- `src/daemon/teardown.ts` exports `StopSessionsResult`, `closeDataplane(handle)`, and `stopSessions(entries, boundMs)`. `stopSessions` calls `closeDataplane` internally.
- `src/daemon/tool-log.ts` exports `ToolLogScope`, `ToolLogLine`, and `logToolResult(logger, scope, line)`.
- `src/daemon/warm-pool-host.ts` exports `warmPoolPolicyOf(policy)`, `DaemonWarmPoolOptions`, and `createDaemonWarmPool(options)`, which returns `{ pool, slotIds, evictFor }`. `createDaemonWarmPool` reads policy through `warmPoolPolicyOf`.

## Contracts

- In `src/daemon/sweep-roots.ts`, candidates are workspace roots plus, when `includeStateRoots` is true, `sessionsDirOf(stateDir)`, `join(stateDir, "runtime")`, and `join(stateDir, "audit")`. Resolvable non-symlink candidates deduplicate by `canon:<​realpath>`; symlinks and unresolvable candidates deduplicate by `raw:<​spelling>`. Only `ENOENT` from `lstatSync` is treated as absent. `bindRoot` failures are kept in `roots` with `failureByRoot` entries spelled as the candidate and codes from `codeOf(error)`, unless an earlier bound root contains the canonical path on the same device. A bound root inside an earlier bound root on the same device is dropped; a later bound root retroactively removes earlier bound or failed roots it covers on the same device. When `deviceOf` throws, the relation is unknown, the nested root is kept, and the pending failure is recorded at most once per code per kept root, excluding relations whose covering root was removed or is inside the new root. Final output filters `failureByRoot` to entries matching a kept root by spelling or canonical form and rebuilds `failureCodes` from those entries in order.
- In `src/daemon/switch-receipt.ts`, `switchReceiptCheckFor` returns `undefined` unless `policy.confinement?.requireBindingReceipt === true`. The returned checker returns `undefined` when `registry.get(sessionId)` is missing or `isBindingReceipt(receipt)` is false; otherwise it calls `verifyBindingReceipt` with the entry's `pinned.realPath`, `sessionId`, `now()`, `authorityOf(authority, sessionId)`, `BINDING_RECEIPT_DEFAULT_SKEW_SECONDS`, and `bindingLive` set from `snapshot().state === "active"`. It returns `receipt.digest` only when `verdict.accepted` is true.
- In `src/daemon/teardown.ts`, `stopSessions` disposes every `health` before starting workers, runs at most `TEARDOWN_CONCURRENCY` (4) controller stops concurrently, and bounds each with `withTimeout(..., boundMs, "REALM_STOPPING")`. Each rejection is stored by index; `closeDataplane` is then awaited for that entry outside the `try`. `closeDataplane` awaits `runtime?.close()` then `dataplane?.close()`. The result sets `failure` from the first indexed failure via `codeOf`, `causeCode` only when that error is a `RealmError`, and `failedTeardowns` to the failure count.
- In `src/daemon/tool-log.ts`, `logToolResult` emits one `logger.info("tool.result", ...)` call. `upId`, `graphId`, `tenancyKind`, `code`, and `causeCode` are included only when not `undefined`; `correlationId`, `sessionId`, `tool`, `outcome`, and `durationMs` are always included. `outcome` is `"done" | "refused" | "error"`.
- In `src/daemon/warm-pool-host.ts`, `warmPoolPolicyOf` returns `policy.warmPool ?? { size: 0, maxAgeMs: 300_000 }`. `evictFor(sessionId)` returns whether `pool.evictOne(...)` returned a value, and schedules `pool.kick()` via `setImmediate` only after a successful eviction. Each eviction attempt's `begin` generates a new correlation id and writes an `admission` audit line; `end` writes a `result` line with that id.

## Connections

- `src/daemon/sweep-roots.ts` depends on `node:fs` (`lstatSync`, `realpathSync`, `statSync`), `node:path`, `../core/errors.js` (`ErrorCode`), `../fs/canonicalize.js` (`errnoOf`), `../fs/root.js` (`bindRoot`, `isInsideRoot`, `PinnedRoot`), `../session/paths.js` (`sessionsDirOf`), and `./sessions.js` (`codeOf`).
- `src/daemon/switch-receipt.ts` depends on `../core/binding-receipt.js`, `../contract/validate.js` (`Policy`), `../cli/receipt-authority.js`, and `./sessions.js` (`SessionRegistry`).
- `src/daemon/teardown.ts` depends on `../core/errors.js`, `../core/timeout.js` (`withTimeout`), and `./sessions.js`.
- `src/daemon/tool-log.ts` depends only on `../core/errors.js` (`ErrorCode`) and `../observe/logger.js` (`Logger`).
- `src/daemon/warm-pool-host.ts` depends on `../audit/log.js` (`appendAudit`), `../contract/validate.js`, `../core/errors.js`, `../observe/ids.js`, `../observe/logger.js`, `../observe/metrics.js`, and `../session/warm-pool.js` (`WarmPool` and related types).

## Review notes

- `src/daemon/sweep-roots.ts`: check dedup key changes against symlink, unresolvable, and `..`-spelling candidates; check any splice path keeps `roots`, `failureByRoot`, and `failureCodes` consistent and does not drop entries whose root remains bound.
- `src/daemon/switch-receipt.ts`: check the `requireBindingReceipt` gate, registry lookup, `bindingLive` source, authority seam, and that only `verdict.accepted` yields a digest.
- `src/daemon/teardown.ts`: check concurrency bound, health-dispose ordering, `REALM_STOPPING` timeout code, first-failure selection by iteration index, and that `closeDataplane` still runs after a failed stop.
- `src/daemon/tool-log.ts`: check conditional-field omission and that no field beyond `ToolLogLine`/`ToolLogScope` reaches the log call.
- `src/daemon/warm-pool-host.ts`: check the default policy, audit pair correlation-id pairing, event-to-metric/log mapping in `observerOf`, and that replenishment fires only after successful eviction.

<!-- openwiki:generated -->

## Files

- `src/daemon/sweep-roots.ts`
- `src/daemon/switch-receipt.ts`
- `src/daemon/teardown.ts`
- `src/daemon/tool-log.ts`
- `src/daemon/warm-pool-host.ts`
