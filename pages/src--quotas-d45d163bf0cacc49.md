<!-- openwiki:v1 {"module":"src/quotas","sourcesHash":"06b16ccc02cbaa2d77d588f77201c2d23a88b333b38578ae4dd3962ca05a3550","sourceSha":"4548e97512c28b602bb631fa32869ff9ffa25585","sources":["src/quotas/capacity.ts","src/quotas/inventory.ts","src/quotas/quotas.ts","src/quotas/reaping.ts","src/quotas/snapshot-gate.ts"]} -->
# src/quotas

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module measures host and state-directory usage and enforces checkpoint, state, tenant, capacity, and orphan-reaping limits before checkpoints are created or removed.

## Interface

- `src/quotas/capacity.ts` exports `CapacityResource`, `CapacityHeadroom`, `CapacityRecord`, `AdmissionCheck`, `measureCapacity(stateDir, sessionIds, fs?)`, and `checkAdmission(record, liveMachines)`. Only `measureCapacity` calls `duBytes` and `listCheckpointRecords` from `src/quotas/inventory.ts` within the given source.
- `src/quotas/inventory.ts` exports `DirEntry`, `FileStat`, `FsSeams`, `nodeFsSeams`, `CheckpointRecord`, `duBytes(dir, seams?)`, `listCheckpointRecords(stateDir, sessionId, seams?)`, `SessionInventory`, `StateInventory`, `collectStateInventory(stateDir, seams?)`, `TenantUsage`, and `groupInventoryByTenant(inventory, tenantOf)`.
- `src/quotas/quotas.ts` exports `QuotaLimits`, `QuotaInput`, `DEFAULT_MAX_CHECKPOINTS_PER_SESSION`, `DEFAULT_MAX_CHECKPOINT_BYTES_PER_SESSION`, `DEFAULT_MAX_STATE_BYTES`, `resolveQuotaLimits`, `CheckpointDescriptor`, `QuotaScope`, `QuotaBreach`, `TenantSessionUsage`, `QuotaFitInput`, `checkQuotaFit`, `EvictionHold`, `HeldCheckpoint`, `EvictionPlan`, `selectEvictionCandidates`, `ExhaustionProjection`, `projectCheckpointExhaustion`, `SessionQuotaUsage`, `formatBytes`, `QuotaRefusalEnvelope`, and `quotaRefusalFromBreach`.
- `src/quotas/reaping.ts` exports `OrphanCandidate`, `OrphanReapOutcome`, `OrphanReapingInput`, and `reapOrphans(input)`, using caller-supplied `sessionAlive`, `evict`, and `audit` callbacks.
- `src/quotas/snapshot-gate.ts` exports `SnapshotQuotaSeams`, `TenantSessionRecords`, `SnapshotQuotaOptions`, `QuotaRefusalError`, and `enforceSnapshotQuota(sessionId, newBytes, quota, seams, options?)`. Within the given source it calls `checkQuotaFit`, `selectEvictionCandidates`, and `quotaRefusalFromBreach` from `src/quotas/quotas.ts`. No call sites outside `src/quotas` are shown.

## Contracts

- `resolveQuotaLimits` in `src/quotas/quotas.ts` uses `??` defaults of 10 checkpoints, 8 GiB per session, and 16 GiB state. `checkQuotaFit` checks count, then per-session bytes, then state bytes, breaching only on strict `>`, and returns the first breach or `undefined`. Tenant aggregation replaces session totals only when `tenant`, `tenantSessions`, and `sessionTenant` are all present; state bytes are never tenant-scoped.
- `selectEvictionCandidates` returns no evictions for an active session, for zero or one complete checkpoint, or for partial records; otherwise it evicts complete records oldest-first by `mtimeMs` then `id`, holding the newest and any `lineageHeld` id.
- `projectCheckpointExhaustion` returns `insufficient-history` for fewer than two checkpoints, non-positive total bytes, or non-positive time span; `within-quota` only when computed daily growth is non-positive; otherwise `projected`, with zero days when remaining headroom is non-positive.
- `measureCapacity` in `src/quotas/capacity.ts` computes CPU headroom from cores at least 50% idle, RAM from `freemem()` clamped at zero against a 2 GiB per-machine constant, and disk from `statfs` free bytes minus `duBytes(stateDir)`, falling back to zero free bytes if `statfs` throws. Per-machine disk is the floored mean size of complete checkpoints, or zero if none. Each headroom is `floor(max(0, free) / perMachine)` when `perMachine > 0`, else zero; `sustainableMachines` is the minimum and `bindingResource` its resource. `diskGrowthBytesPerDay` is always `null` and `perMachine.provenance` is always `"checkpoint-committed"` in this code. `checkAdmission` admits only when `liveMachines <​ sustainableMachines`, else returns `refused`/`POLICY_DENIED`/`retryable: false` with a formatted reason.
- `duBytes` in `src/quotas/inventory.ts` treats unreadable directories as zero, missing files as zero bytes, and runs 16 workers; sizes are accumulated after each awaited `stat`. `listCheckpointRecords` marks a record complete only when `manifest.json` stats successfully, uses manifest then directory `mtimeMs` then zero, and sorts by `mtimeMs` then `id`. `collectStateInventory` unions `sessions/*.json` ids with directory names under `checkpoints/`, sets `bound` from existence of `workspaces/<​id>.json`, and reports zero for absent stack directories. `groupInventoryByTenant` excludes sessions absent from `tenantOf` and counts only complete checkpoints.
- `enforceSnapshotQuota` in `src/quotas/snapshot-gate.ts` counts only complete records, adds one pending checkpoint and `newBytes`, evicts in plan order until `checkQuotaFit` passes, and throws `QuotaRefusalError` (a `RealmError` with code `POLICY_DENIED`, plus `quota` and `refusal` fields) if a breach remains. A throwing `probeActive` is treated as active. Tenant scoping applies only when `tenant`, `tenantOf`, and `listTenantSessions` are all present. When `heldByLineage` is true, it first checks a reserve breach requiring two evictable slots beyond the held set. `lineageHeld()` is invoked before eviction only when the unheld plan has candidates; its throw propagates.
- `reapOrphans` in `src/quotas/reaping.ts` processes candidates newest-first, protects live sessions and those with `nowMs - mtimeMs <​= graceMs`, otherwise awaits `evict` before recording `reaped`; a throwing `evict` aborts the pass. `audit` is called once per processed candidate.

## Connections

- `src/quotas/capacity.ts` depends on `node:fs/promises` (`statfs`), `node:os` (`cpus`, `freemem`, `totalmem`, `uptime`), and `src/quotas/inventory.ts`.
- `src/quotas/inventory.ts` depends on `node:fs/promises`, `node:path`, `checkpointSessionDirOf` from `src/session/paths.js`, and the `CheckpointDescriptor` type from `src/quotas/quotas.ts`.
- `src/quotas/quotas.ts` has no imports in the given source.
- `src/quotas/snapshot-gate.ts` depends on `RealmError` from `src/core/errors.js`, types from `src/quotas/inventory.ts`, and functions and types from `src/quotas/quotas.ts`.
- `src/quotas/reaping.ts` has no imports; all effects arrive through `OrphanReapingInput` callbacks.

## Review notes

- Check strictness at boundaries: `>` in `checkQuotaFit`, `<​` in `checkAdmission`, and `<​=` in the reaping grace window.
- Check that completeness filtering stays consistent across `src/quotas/capacity.ts`, `src/quotas/inventory.ts`, `src/quotas/quotas.ts`, and `src/quotas/snapshot-gate.ts`; partial records must remain non-evictable and non-counted where the code filters them.
- Check tenant changes require all three scoping inputs and keep eviction inside the creating session.
- Check `lineageHeld` read timing and throw propagation in `src/quotas/snapshot-gate.ts`, especially the lazy read for plain creates.
- Check `duBytes` worker changes for lost updates, termination when the queue empties, and the missing-directory-as-zero behaviour.
- Check any change to RAM per machine, reserve size, defaults, or headroom units against every consumer of `CapacityRecord` and `QuotaLimits` fields.

<!-- openwiki:generated -->

## Files

- `src/quotas/capacity.ts`
- `src/quotas/inventory.ts`
- `src/quotas/quotas.ts`
- `src/quotas/reaping.ts`
- `src/quotas/snapshot-gate.ts`
