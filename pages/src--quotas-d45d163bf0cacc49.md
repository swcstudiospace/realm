<!-- openwiki:v1 {"module":"src/quotas","sourcesHash":"4585ef7ccdf43494423678d0f571417962fb74b4879e12d99589e7c89d86a429","sourceSha":"7147ff8103ae34007b257efcf0b8c1abc8115544","sources":["src/quotas/capacity.ts","src/quotas/inventory.ts","src/quotas/quotas.ts","src/quotas/reaping.ts","src/quotas/snapshot-gate.ts"]} -->
# src/quotas

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/quotas` measures state-directory and host usage, checks checkpoint, state, tenant, and host capacity against limits, selects checkpoints for eviction, and reaps orphan checkpoints.

## Interface

- `src/quotas/capacity.ts` exports `CapacityResource`, `CapacityHeadroom`, `CapacityRecord`, `AdmissionCheck`, `measureCapacity`, and `checkAdmission`. `measureCapacity` calls `duBytes` and `listCheckpointRecords` from `src/quotas/inventory.ts`; `checkAdmission` is a standalone function of a `CapacityRecord` and a live count.
- `src/quotas/inventory.ts` exports `DirEntry`, `FileStat`, `FsSeams`, `nodeFsSeams`, `CheckpointRecord`, `DuOptions`, `duBytes`, `listCheckpointRecords`, `SessionInventory`, `StateInventory`, `collectStateInventory`, `TenantUsage`, and `groupInventoryByTenant`.
- `src/quotas/quotas.ts` exports `QuotaLimits`, `QuotaInput`, `DEFAULT_MAX_CHECKPOINTS_PER_SESSION`, `DEFAULT_MAX_CHECKPOINT_BYTES_PER_SESSION`, `DEFAULT_MAX_STATE_BYTES`, `resolveQuotaLimits`, `CheckpointDescriptor`, `QuotaScope`, `QuotaBreach`, `TenantSessionUsage`, `QuotaFitInput`, `checkQuotaFit`, `EvictionHold`, `HeldCheckpoint`, `EvictionPlan`, `selectEvictionCandidates`, `ExhaustionProjection`, `projectCheckpointExhaustion`, `SessionQuotaUsage`, `formatBytes`, `QuotaRefusalEnvelope`, and `quotaRefusalFromBreach`.
- `src/quotas/reaping.ts` exports `OrphanCandidate`, `OrphanReapOutcome`, `OrphanReapingInput`, and `reapOrphans`, which acts only through the supplied `sessionAlive`, `evict`, and `audit` callbacks.
- `src/quotas/snapshot-gate.ts` exports `SnapshotQuotaSeams`, `TenantSessionRecords`, `SnapshotQuotaOptions`, `QuotaRefusalError`, and `enforceSnapshotQuota`, which calls `checkQuotaFit`, `quotaRefusalFromBreach`, and `selectEvictionCandidates` from `src/quotas/quotas.ts`. No callers outside this module are visible in the given source.

## Contracts

- In `src/quotas/quotas.ts`, `resolveQuotaLimits` substitutes the exported defaults only for `undefined` fields. `checkQuotaFit` returns the first breach in count, per-session bytes, then state bytes order, using strict `>` comparisons; it returns `undefined` if none breach. Tenant aggregation replaces the single-session count and bytes only when `tenant`, `tenantSessions`, and `sessionTenant` are all present; the state-bytes check always uses `input.stateBytes`.
- `selectEvictionCandidates` returns no evictions for an active session or for zero or one complete checkpoint. Otherwise it sorts complete checkpoints by `mtimeMs`, then `id`, holds the newest, any `lineageHeld` ids, and all incomplete entries, and returns the remaining complete checkpoints oldest-first.
- `projectCheckpointExhaustion` returns `insufficient-history` for fewer than two checkpoints, non-positive total bytes, or non-positive time span; otherwise it computes growth as total bytes divided by span days and floors the remaining days.
- In `src/quotas/inventory.ts`, `duBytes` uses 16 workers; a missing directory contributes 0. In strict mode a present-but-unreadable path throws `POLICY_DENIED`; with `onUnreadable`, it contributes 0 and invokes the callback; without either, a `stat` error is rethrown. `listCheckpointRecords` returns `[]` for a missing session directory, throws `POLICY_DENIED` for other `readdir` failures or unreadable checkpoint contents, marks completeness by presence of `manifest.json`, and sorts by `mtimeMs`, then `id`.
- `collectStateInventory` treats missing `sessions` and `checkpoints` directories as empty, unions session-record ids with checkpoint directory names, and sums the fixed stack directory list. `groupInventoryByTenant` excludes sessions absent from the supplied map and counts only complete checkpoints.
- In `src/quotas/capacity.ts`, each `headroom` computes `sustainable` as `floor(max(0, free) / perMachine)` when `perMachine > 0`, else 0. `sustainableMachines` is the minimum across CPU, RAM, and disk entries, and `bindingResource` is the first entry attaining that minimum. Disk per-machine uses `max(1, diskPerMachine)`; `perMachineDiskBytes` is the floored mean over complete checkpoints, or 0 when there are none. `checkAdmission` admits only when `liveMachines <​ sustainableMachines`; otherwise it returns `admitted: false` with `code: "POLICY_DENIED"` and `retryable: false`.
- In `src/quotas/snapshot-gate.ts`, `enforceSnapshotQuota` counts only complete records, returns immediately when the post-create fit passes, treats a throwing `probeActive` as active, evicts plan entries in order while rechecking fit before each eviction, and throws `QuotaRefusalError` with the final breach if fit still fails. A lineage-held create first checks `EVICTABLE_RESERVE` (2) via `heldReserveBreach`. In `src/quotas/reaping.ts`, `reapOrphans` processes candidates newest-first, protects live sessions and candidates with `nowMs - mtimeMs <​= graceMs`, awaits `evict` for others, audits every processed outcome, and propagates an `evict` throw, aborting the pass.

## Connections

- `src/quotas/capacity.ts` depends on `node:fs/promises` (`statfs`), `node:os`, and `src/quotas/inventory.ts`.
- `src/quotas/inventory.ts` depends on `node:fs/promises`, `node:path`, `checkpointSessionDirOf` from `src/session/paths.js`, `makeRealmError` from `src/core/errors.js`, `errnoOf` from `src/fs/canonicalize.js`, and the `CheckpointDescriptor` type from `src/quotas/quotas.ts`.
- `src/quotas/snapshot-gate.ts` depends on `RealmError` from `src/core/errors.js`, `CheckpointRecord` from `src/quotas/inventory.ts`, and functions and types from `src/quotas/quotas.ts`.
- `src/quotas/quotas.ts` and `src/quotas/reaping.ts` have no imports in the given source; both operate on caller-supplied values and callbacks.

## Review notes

- Check changes to breach ordering, strict `>` thresholds, sorting tie-breaks by `id`, and the complete-only filtering in `listCheckpointRecords`, `collectStateInventory`, `groupInventoryByTenant`, `selectEvictionCandidates`, and `enforceSnapshotQuota`.
- Check `duBytes` worker accounting, absent-versus-unreadable error handling, and the strict and `onUnreadable` branches; check `statfsFreeBytes` returning 0 on error and the CPU idle threshold of 0.5 in `measureCapacity`.
- Check tenant scoping requires all three inputs in both `checkQuotaFit` and `enforceSnapshotQuota`, and that eviction remains within the creating session while tenant totals aggregate other sessions.
- Check `lineageHeld` handling, `EVICTABLE_RESERVE` arithmetic, `probeActive` failure mapping to active, and the fields carried by `QuotaRefusalError`.
- Check `reapOrphans` grace comparison (`<​=`), newest-first order, audit calls, and abort behaviour when `evict` throws; check any new stack directory is added to `STACK_DIRS`, and any default change updates `DEFAULT_MAX_*` and `resolveQuotaLimits` together.

<!-- openwiki:generated -->

## Files

- `src/quotas/capacity.ts`
- `src/quotas/inventory.ts`
- `src/quotas/quotas.ts`
- `src/quotas/reaping.ts`
- `src/quotas/snapshot-gate.ts`
