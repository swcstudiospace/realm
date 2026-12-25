<!-- openwiki:v1 {"module":"src/quotas","sourcesHash":"a0f8af46dbcb53494f7851cfca3edd89c8bc91759a8ff1ee2ca85ff38b94c188","sourceSha":"89ba8522d43b64ddefbd2de590fdec3e524dc7bb","sources":["src/quotas/capacity.ts","src/quotas/inventory.ts","src/quotas/quotas.ts","src/quotas/reaping.ts","src/quotas/snapshot-gate.ts"]} -->
# src/quotas

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module measures host capacity and state-directory usage, enforces checkpoint and state quotas, selects evictions, gates snapshot creation, and reaps orphaned checkpoints.

## Interface

- `src/quotas/capacity.ts` exports `CapacityResource`, `CapacityHeadroom`, `CapacityRecord`, `AdmissionCheck`, `measureCapacity`, and `checkAdmission`. Within the shown sources, `measureCapacity` calls `duBytes` and `listCheckpointRecords` from `src/quotas/inventory.ts`.
- `src/quotas/inventory.ts` exports `DirEntry`, `FileStat`, `FsSeams`, `nodeFsSeams`, `CheckpointRecord`, `SessionInventory`, `StateInventory`, `TenantUsage`, `duBytes`, `listCheckpointRecords`, `collectStateInventory`, and `groupInventoryByTenant`.
- `src/quotas/quotas.ts` exports `QuotaLimits`, `QuotaInput`, `QuotaScope`, `QuotaBreach`, `TenantSessionUsage`, `QuotaFitInput`, `EvictionHold`, `HeldCheckpoint`, `EvictionPlan`, `ExhaustionProjection`, `SessionQuotaUsage`, `QuotaRefusalEnvelope`, the `DEFAULT_MAX_*` constants, `resolveQuotaLimits`, `checkQuotaFit`, `selectEvictionCandidates`, `projectCheckpointExhaustion`, `formatBytes`, and `quotaRefusalFromBreach`.
- `src/quotas/reaping.ts` exports `OrphanCandidate`, `OrphanReapOutcome`, `OrphanReapingInput`, and `reapOrphans`, driven entirely by caller-supplied `sessionAlive`, `evict`, and `audit` callbacks.
- `src/quotas/snapshot-gate.ts` exports `SnapshotQuotaSeams`, `TenantSessionRecords`, `SnapshotQuotaOptions`, `QuotaRefusalError`, and `enforceSnapshotQuota`; it calls `checkQuotaFit`, `selectEvictionCandidates`, and `quotaRefusalFromBreach`.

## Contracts

- `resolveQuotaLimits` in `src/quotas/quotas.ts` substitutes `10`, `8 GiB`, and `16 GiB` only for `undefined` fields. `checkQuotaFit` checks checkpoint count, then checkpoint bytes, then state bytes, returning the first breach where usage strictly exceeds the limit, otherwise `undefined`. Tenant aggregation applies only when `tenant`, `tenantSessions`, and `sessionTenant` are all present; state bytes are never re-aggregated.
- `selectEvictionCandidates` returns no evictions when the session is active; holds all partials, a sole committed checkpoint, the newest committed checkpoint, and any `lineageHeld` id; and returns the rest oldest-first by `mtimeMs`, then `id`. `projectCheckpointExhaustion` returns `insufficient-history` for fewer than two checkpoints, non-positive total, or non-positive time span, and `0` days when already past the cap.
- `measureCapacity` in `src/quotas/capacity.ts` builds CPU, RAM, and disk headrooms, computes `sustainable` as `floor(max(0,free)/perMachine)` clamped at zero (`0` when `perMachine <​= 0`), and sets `sustainableMachines`/`bindingResource` to the minimum, with ties keeping the earlier resource. Disk per-machine cost is the floored mean of complete checkpoints (`0` if none); `diskGrowthBytesPerDay` is always `null` and `perMachine.provenance` is always `"checkpoint-committed"` here. `checkAdmission` admits only when `liveMachines <​ sustainableMachines`, else returns `refusal: {state:"refused", code:"POLICY_DENIED", retryable:false}`.
- `duBytes` in `src/quotas/inventory.ts` treats unreadable directories as zero and missing paths via `FsSeams.stat` as `undefined`. `listCheckpointRecords` marks a checkpoint `complete` only when `manifest.json` stats succeed, and sorts by `mtimeMs` then `id`. `groupInventoryByTenant` excludes unmapped sessions and counts only complete checkpoints.
- `reapOrphans` in `src/quotas/reaping.ts` processes candidates newest-first, protects live sessions and candidates with `nowMs - mtimeMs <​= graceMs`, otherwise awaits `evict` before recording `reaped`; `audit` is invoked once per candidate and an `evict` throw aborts the pass.
- `enforceSnapshotQuota` in `src/quotas/snapshot-gate.ts` counts only complete records plus the pending create. For `heldByLineage`, `heldReserveBreach` runs before the initial fit using a reserve of `2`. If the initial fit passes it returns without probing or evicting. A `probeActive` throw is treated as active. It evicts in plan order, re-checking fit before each eviction, then throws `QuotaRefusalError` (`RealmError` with code `POLICY_DENIED`, carrying `quota` and `refusal`) if a breach remains.

## Connections

- `src/quotas/capacity.ts` depends on `node:fs/promises` (`statfs`), `node:os`, and `src/quotas/inventory.ts`.
- `src/quotas/inventory.ts` depends on `node:fs/promises`, `node:path`, `checkpointSessionDirOf` from `../session/paths.js`, and `CheckpointDescriptor` from `src/quotas/quotas.ts`.
- `src/quotas/snapshot-gate.ts` depends on `RealmError` from `../core/errors.js`, `CheckpointRecord` from `src/quotas/inventory.ts`, and functions from `src/quotas/quotas.ts`.
- `src/quotas/quotas.ts` and `src/quotas/reaping.ts` have no imports in the shown source; both operate only on their arguments.

## Review notes

- Check boundary comparisons (`>`, `<​`, `<​=`) in quota fit, admission, grace window, CPU idleness (`idle/total >= 0.5`), and eviction ordering, since each is load-bearing.
- Check any change to tenant scoping: all three tenant inputs must gate aggregation, and eviction must remain within the creating session in `src/quotas/snapshot-gate.ts`.
- Check the two-pass `selectEvictionCandidates` call and lazy `lineageHeld()` read in `src/quotas/snapshot-gate.ts`; reading lineage earlier or unconditionally changes throw/refusal behaviour.
- Check `duBytes` concurrency (`DU_WALK_CONCURRENCY = 16`) and its local-accumulation pattern; changing how `total` is updated risks lost updates.
- Check refusal shapes remain structured (`QuotaRefusalError.refusal`, `AdmissionCheck.refusal`) rather than requiring callers to parse `advice` or `reason` strings.

<!-- openwiki:generated -->

## Files

- `src/quotas/capacity.ts`
- `src/quotas/inventory.ts`
- `src/quotas/quotas.ts`
- `src/quotas/reaping.ts`
- `src/quotas/snapshot-gate.ts`
