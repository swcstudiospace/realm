<!-- openwiki:v1 {"module":"src/quotas","sourcesHash":"c62ab40ec6e4d3556d5fb0b0249edc7bc4bd042676bfd953e9e4a1e8e6117c18","sourceSha":"21168a1ef876ead69cce7ae8c64d695986cf5461","sources":["src/quotas/capacity.ts","src/quotas/inventory.ts","src/quotas/quotas.ts","src/quotas/reaping.ts","src/quotas/snapshot-gate.ts"]} -->
# src/quotas

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module measures host and state-directory usage, checks it against quota limits, and decides whether checkpoints may be created, retained, evicted, or reaped.

## Interface

No external callers are shown in the given source; only the internal calls below are visible.

`src/quotas/capacity.ts` exports `CapacityResource`, `CapacityHeadroom`, `CapacityRecord`, `measureCapacity`, `AdmissionCheck`, and `checkAdmission`. `measureCapacity` calls `duBytes` and, via `perMachineDiskBytes`, `listCheckpointRecords` from `src/quotas/inventory.ts`.

`src/quotas/inventory.ts` exports `DirEntry`, `FileStat`, `FsSeams`, `nodeFsSeams`, `CheckpointRecord`, `DuOptions`, `duBytes`, `listCheckpointRecords`, `SessionInventory`, `StateInventory`, `collectStateInventory`, `TenantUsage`, and `groupInventoryByTenant`. `collectStateInventory` calls `listCheckpointRecords` and `duBytes`.

`src/quotas/quotas.ts` exports `QuotaLimits`, `QuotaInput`, `DEFAULT_MAX_CHECKPOINTS_PER_SESSION`, `DEFAULT_MAX_CHECKPOINT_BYTES_PER_SESSION`, `DEFAULT_MAX_STATE_BYTES`, `resolveQuotaLimits`, `CheckpointDescriptor`, `QuotaScope`, `QuotaBreach`, `TenantSessionUsage`, `QuotaFitInput`, `checkQuotaFit`, `EvictionHold`, `HeldCheckpoint`, `EvictionPlan`, `selectEvictionCandidates`, `ExhaustionProjection`, `projectCheckpointExhaustion`, `SessionQuotaUsage`, `formatBytes`, `QuotaRefusalEnvelope`, and `quotaRefusalFromBreach`.

`src/quotas/reaping.ts` exports `OrphanCandidate`, `OrphanReapOutcome`, `OrphanReapingInput`, and `reapOrphans`, which invokes the caller-supplied `sessionAlive`, `evict`, and `audit` functions.

`src/quotas/snapshot-gate.ts` exports `SnapshotQuotaSeams`, `TenantSessionRecords`, `SnapshotQuotaOptions`, `QuotaRefusalError`, and `enforceSnapshotQuota`. The latter calls `checkQuotaFit`, `selectEvictionCandidates`, and `quotaRefusalFromBreach`, plus seam functions `listRecords`, `readStateBytes`, `probeActive`, `evict`, `lineageHeld`, and optionally `listTenantSessions`.

## Contracts

In `src/quotas/capacity.ts`, `headroom` computes `sustainable` as `floor(max(0, free) / perMachine)` when `perMachine > 0`, else `0`. `measureCapacity` builds frozen headrooms for `cpu`, `ram`, and `disk` in that order, selects the lowest `sustainable` as `sustainableMachines` with its `bindingResource`, hardcodes `perMachine.provenance` to `"checkpoint-committed"`, `diskGrowthBytesPerDay` to `null`, and `RAM_BYTES_PER_MACHINE` to 2 GiB. `checkAdmission` admits only when `liveMachines <​ record.sustainableMachines`; otherwise it returns `admitted: false` with `state: "refused"`, `code: "POLICY_DENIED"`, and `retryable: false`. `statfsFreeBytes` returns `0` on error.

In `src/quotas/inventory.ts`, `statPath` returns `undefined` for `ENOENT`/`ENOTDIR` and rethrows other errors. `duBytes` returns `0` for an absent directory, uses 16 workers, and on unreadable entries either throws `makeRealmError("POLICY_DENIED")` in `strict` mode, calls `onUnreadable` if provided, or rethrows from a non-strict walk without that callback. `listCheckpointRecords` returns `[]` when its directory read fails, marks `complete` from the presence of `manifest.json`, and sorts by `mtimeMs` then `id`. `collectStateInventory` unions session ids from `sessions/*.json` files and `checkpoints/` directory names, reads absent directories as empty, and sums a fixed `STACK_DIRS` list. `groupInventoryByTenant` excludes sessions missing from `tenantOf`, counts only `complete` checkpoints, and sorts by tenant, then session id.

In `src/quotas/quotas.ts`, `resolveQuotaLimits` substitutes defaults only for `undefined` fields via `??`. `checkQuotaFit` aggregates tenant counts and bytes only when `tenant`, `tenantSessions`, and `sessionTenant` are all present, then checks count, per-session bytes, and state bytes in that order, returning the first `QuotaBreach` or `undefined`, using strict `>` comparisons. `selectEvictionCandidates` returns no evictions for an active session or for at most one committed checkpoint, holds partials and the newest committed checkpoint, excludes `lineageHeld` ids from `evict`, and returns `evict` oldest-first. `projectCheckpointExhaustion` returns `insufficient-history` for fewer than two checkpoints, non-positive total, or non-positive time span. `quotaRefusalFromBreach` maps a breach to `state: "quota-exhausted"`, `retryable: false`, `reason` and `scope` set to `breach.scope`, and `message` set to `breach.advice`.

In `src/quotas/reaping.ts`, `reapOrphans` sorts candidates newest-first, protects live sessions and candidates with `nowMs - mtimeMs <​= graceMs`, otherwise awaits `evict`, audits every outcome, and lets an `evict` throw propagate.

In `src/quotas/snapshot-gate.ts`, `enforceSnapshotQuota` returns when the initial post-create fit passes. A `probeActive` throw is caught and treated as active. When `heldByLineage` is true, `heldReserveBreach` is checked before eviction and throws `QuotaRefusalError` on failure. Otherwise it evicts oldest-first, stopping when the fit passes, then throws `QuotaRefusalError` carrying `quota` and `refusal` fields if a breach remains.

## Connections

`src/quotas/capacity.ts` depends on `node:fs/promises`, `node:os`, and `src/quotas/inventory.ts`. `src/quotas/inventory.ts` depends on `node:fs/promises`, `node:path`, `checkpointSessionDirOf` from `src/session/paths.ts`, `makeRealmError` from `src/core/errors.ts`, `errnoOf` from `src/fs/canonicalize.ts`, and the `CheckpointDescriptor` type from `src/quotas/quotas.ts`. `src/quotas/quotas.ts` and `src/quotas/reaping.ts` have no imports in the given source. `src/quotas/snapshot-gate.ts` depends on `RealmError` from `src/core/errors.ts`, types from `src/quotas/inventory.ts`, and functions and types from `src/quotas/quotas.ts`.

## Review notes

Check changes to comparison operators and check ordering in `checkQuotaFit`, `checkAdmission`, and `reapOrphans`, since boundary values change admission, refusal, and reaping outcomes. Check the tenant-aggregation guard in `quotas.ts` and the `tenantScoped` guard in `snapshot-gate.ts`, which require every participating field to be present. Check `duBytes` worker, queue, and `total` updates for lost or double counting. Check that `selectEvictionCandidates` and `snapshot-gate.ts` retain the active, partial, newest, only-checkpoint, and lineage holds, and that `EVICTABLE_RESERVE` and `heldReserveBreach` arithmetic remain consistent. Check error paths: which filesystem errors become `0`, `undefined`, or `[]` in `inventory.ts`, which become `POLICY_DENIED`, and which propagate from `reapOrphans` and `enforceSnapshotQuota`.

<!-- openwiki:generated -->

## Files

- `src/quotas/capacity.ts`
- `src/quotas/inventory.ts`
- `src/quotas/quotas.ts`
- `src/quotas/reaping.ts`
- `src/quotas/snapshot-gate.ts`
