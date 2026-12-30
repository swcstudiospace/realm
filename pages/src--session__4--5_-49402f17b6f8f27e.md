<!-- openwiki:v1 {"module":"src/session (4/5)","sourcesHash":"9a3cf2024ab85548b5ab0ec5985aa933c1bc7cb1bb6dfa7783749aca7664cefd","sourceSha":"7904749970926744c16880c2f8a333ba86f2bfbd","sources":["src/session/reset.ts","src/session/runner-record.ts","src/session/state-seal.ts","src/session/store.ts","src/session/tar-extract.ts","src/session/warm-pool.ts","src/session/workspace-binding.ts"]} -->
# src/session (4/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase persists per-session state and coordinates sandboxes, checkpoints, warm capacity, runner processes, and workspace ownership.

## Interface

- `src/session/reset.ts` exports `planReset`, `runReset`, `rollbackReset`, `resetStatus`, and `libraryCheckpointOps`, plus `ResetPorts`, `ResetDeps`, `ResetBounds`, `ResetPlan`, and `ResetOutcome`. `runReset` and `rollbackReset` acquire the reset lock, invoke the optional fence, then dispatch to internal locked bodies; `drive` executes the six `RESET_STEPS`.
- `src/session/runner-record.ts` exports `runnerRecordOf`, `writeRunnerRecord`, `readRunnerRecord`, `groupHasMembers`, `stopRecordedRunner`, `RunnerRecord`, and `LeaderState`.
- `src/session/state-seal.ts` exports `stateSealerOver`, returning a `StateSealer` with `seal` and `holds`.
- `src/session/store.ts` exports `SessionStore` with `save`, `loadWithHash`, `load`, `list`, `quarantine`, `listQuarantined`, `pruneQuarantine`, and `delete`, plus `QUARANTINE_RETENTION_MS`.
- `src/session/tar-extract.ts` exports `extractTar(archive, destination)`, returning the number of created entries.
- `src/session/warm-pool.ts` exports `WarmPool` with `slotIds`, `count`, `evictOne`, `adopt`, `status`, `replenish`, `kick`, `start`, and `stop`, plus `scanWarmSlots`.
- `src/session/workspace-binding.ts` exports `acquireBinding`, `tryAcquireBinding`, `releaseBinding`, `bindingIsLive`, `bindingRemoval`, `BindingOptions`, and `BindingHandle`. No external call sites are shown in the provided sources.

## Contracts

- Reset targets must parse as one session and match `deps.entry.sessionId`; fresh runs require a 64-hex confirmation equal to a clean inventory digest. Steps persist the journal after each effect. Failures invoke rollback; undo failure sets `rollback-failed` and throws `RESET_ROLLBACK_FAILED`. Committed or absent journals refuse rollback with `RESET_REFUSED`. Port calls are bounded by `ResetBounds`, with timeouts mapped to `TOOL_TIMEOUT`. Verify rechecks workspace, lineage, policy, image, scratch, audit head, sandbox activity, and binding-receipt acceptance.
- `src/session/runner-record.ts` accepts a runner only when `/proc` shows a live process whose `pgid` equals its `pid`. Records require `schema: 1`, positive `pid`, `pgid === pid`, non-negative `startTicks`, and non-empty `bootId`. `stopRecordedRunner` returns `false` for a reused pid, sends `SIGTERM` only while leader identity matches, and sends `SIGKILL` only after the grace wait under the same identity check.
- `src/session/state-seal.ts` signs `realm-state-seal\n` plus the canonical digest of domain and payload; `holds` rejects tags not matching 128 lowercase hex characters, then compares recomputed and presented bytes with `timingSafeEqual`.
- `src/session/store.ts` validates records before writing, uses atomic replacement keyed by `expectedPriorSha256`, creates session directories with mode `0700`, and lists only regular `.json` files whose stems pass `isSessionId`. Quarantine operates through pinned directories and descriptor identity checks, rejects oversize records with `SCHEMA_INVALID`, preserves bytes through hard-link or copy paths, and throws `LOCK_CONFLICT`, `PATH_ESCAPE`, or `CLEANUP_FAILED` on identity, path, or cleanup failures.
- `src/session/tar-extract.ts` accepts only regular files, directories, and symlinks; validates checksums; rejects absolute, empty, `.` or `..` paths; refuses duplicate names, descendants of created symlinks, archives over 200,000 entries, and extracts over 512 MiB. Files are opened with `O_CREAT|O_EXCL|O_NOFOLLOW`.
- `src/session/warm-pool.ts` treats slots as cap-counted files, not containers. Slots require `schema: 1`, matching `slotId`, safe-integer timestamps with `readyAtMs >= createdAtMs`, and the configured image within the age window, allowing 30 seconds of future skew. Consumption is an atomic rename; replenishment is single-flight, retries failed probes three times, and rechecks capacity immediately before writing.
- `src/session/workspace-binding.ts` publishes a synced temporary owner file by `link`; `EEXIST` means held. Takeover is limited to three attempts and requires a differing boot, dead pid, or differing start ticks. Malformed or non-regular lock files throw `LOCK_CONFLICT` and are not taken over. In-process waiters use a FIFO chain; expired waits throw `TOOL_TIMEOUT` when `waitMs > 0`, otherwise `LOCK_CONFLICT`. `releaseBinding` returns failures instead of throwing.

## Connections

- `src/session/reset.ts` depends on audit chain/log, binding and reset contracts, errors, timeouts, checkpoint lineage, lineage storage, reset inventory/journal/lock modules, and workspace registry types.
- `src/session/runner-record.ts` depends on Node filesystem/path/process APIs, errors, timeout, atomic writes, root binding, session paths, and `/proc` identity reading.
- `src/session/state-seal.ts` depends on the daemon anchor key and canonical JSON digest.
- `src/session/store.ts` depends on contract validation, atomic writes, canonical filesystem helpers, root binding, session paths, and stranded-trace pruning.
- `src/session/tar-extract.ts` depends only on Node filesystem/path APIs and realm errors.
- `src/session/warm-pool.ts` depends on validated pool policy, errors, timeout, canonical path helpers, and warm-pool paths.
- `src/session/workspace-binding.ts` depends on canonical filesystem helpers, checkpoint-lock removal, process identity, and binding path helpers.

## Review notes

- Check that any new reset step is added to `RESET_STEPS`, `STEP_PLAN`, `executeStep`, `STEP_WRITES_WORKSPACE`, journal persistence, and rollback behaviour.
- Preserve identity checks before signalling, unlinking, restoring, or adopting: session id, inode/device, pid/start ticks/boot id, directory pins, and prior-content hashes.
- Preserve bounded waits, single-flight or lock ownership, and failure-code mapping; do not replace returned release failures with throws.
- For filesystem changes, test symlink swaps, reused names, concurrent writers, partial writes, and crash points between effect, journal write, and audit flag updates.

<!-- openwiki:generated -->

## Files

- `src/session/reset.ts`
- `src/session/runner-record.ts`
- `src/session/state-seal.ts`
- `src/session/store.ts`
- `src/session/tar-extract.ts`
- `src/session/warm-pool.ts`
- `src/session/workspace-binding.ts`
