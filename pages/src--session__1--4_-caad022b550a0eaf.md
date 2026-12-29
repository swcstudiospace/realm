<!-- openwiki:v1 {"module":"src/session (1/4)","sourcesHash":"a483bc8f361dc439f86fb97c4c79ab609a9692fffd96aabf533d14b44c59bd7e","sourceSha":"73a621fadeff0ebe5400751212d5de90b78acb94","sources":["src/session/boundary-staleness.ts","src/session/break-glass-store.ts","src/session/checkpoint-export.ts","src/session/checkpoint-import.ts","src/session/checkpoint-lineage.ts","src/session/checkpoint-lock.ts","src/session/checkpoint-manifest.ts","src/session/checkpoint-quota.ts","src/session/checkpoint-recovery.ts","src/session/checkpoint.ts","src/session/clean-room-stage.ts","src/session/clean-room.ts","src/session/crew-store.ts"]} -->
# src/session (1/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part provides session-scoped checkpointing, lineage recording, locking, quota handling, recovery, and related persisted records for workspaces.

Interface

- `src/session/checkpoint.ts` exports `snapshotWorkspace`, `restoreWorkspace`, `scanWorkspaceEntries`, `scanTree`, `copyTree`, `sameEntries`, `readCheckpoint`, `CHECKPOINT_OP_TIMEOUT_MS`, `TREE_DIR`, and the `CheckpointScope`, `SnapshotRequest`, `RestoreRequest`, and `CheckpointResult` types.
- `src/session/checkpoint-lineage.ts` exports `snapshotRecorded`, `restoreRecorded`, `takeBoundarySnapshot`, `BoundaryRequest`, `BoundaryResult`, `SnapshotRecordRequest`, and `RestoreRecordRequest`. `takeBoundarySnapshot` calls `boundaryStaleness` from `src/session/boundary-staleness.ts` on repeats.
- `src/session/boundary-staleness.ts` exports `boundaryStaleness` and `Staleness`; `src/session/checkpoint-export.ts` exports `exportCheckpointTree`; `src/session/checkpoint-import.ts` exports `importCheckpoint`, `removeImportedCheckpoint`, and `ImportRequest`.
- `src/session/checkpoint-lock.ts` exports `acquireSessionLock`, `releaseSessionLock`, `withStartLock`, `removeSeenLock`, and `lockRemoval`; `src/session/checkpoint-manifest.ts` exports `parseManifest`, `syncDirectory`, `writeManifestDurably`, `writeManifestBytesDurably`, `MODE_BITS`, `MANIFEST_SCHEMA`, `MANIFEST_FILE`, `ManifestEntry`, and `CheckpointManifest`.
- `src/session/checkpoint-quota.ts` exports `refuseReservedBoundaryId`, `planEvictions`, `commitEvictions`, `BOUNDARY_ID_PREFIX`, `BOUNDARY_ID_HEX_LENGTH`, `Bound`, and `PlanEvictionsRequest`; `src/session/checkpoint-recovery.ts` exports `recoverInterruptedRestores`, `RestoreRecovery`, `WORK_DIR_PREFIX`, `STAGE_DIR`, `BACKUP_DIR`, `COMMITTED_FILE`, and `BACKED_UP_FILE`.
- `src/session/break-glass-store.ts` exports `BreakGlassStore` with `load`, `save`, and `sessions`; `src/session/crew-store.ts` exports `CrewStore` with `read`, `load`, `write`, `list`, and `activeMembers`, plus `CrewRecordListing`.
- `src/session/clean-room-stage.ts` exports `isCleanRoomSource`, `removeStagedTree`, `stageCleanRoom`, `sweepCleanRoomStages`, `CleanRoomSource`, `GitArchiveRunner`, `GitResolveRunner`, `StagedCleanRoom`, and `StageDeps`; `src/session/clean-room.ts` exports `runCleanRoom`, `CleanRoomRequest`, and `CleanRoomPorts`.

Contracts

- `boundaryStaleness` catches any error and returns `stale: undefined` with one warning prefixed by the `RealmError` code, or `SCHEMA_INVALID` for non-`RealmError` values. On success, `warnings` is empty when entries match and contains the single `STALE_BOUNDARY_WARNING` string when they do not; the function does not throw for that mismatch.
- `exportCheckpointTree` and `importCheckpoint` compare copied entries with `sameEntries` against the source manifest and throw `SCHEMA_INVALID` on mismatch; `exportCheckpointTree` returns the sha256 hex of `JSON.stringify(manifest.entries)`.
- `importCheckpoint` reserves the destination by `mkdir` without parents: `EEXIST` maps to `SCHEMA_INVALID`, other failures to `WRITE_NOT_ATOMIC`. It writes the manifest bytes only after the tree copy matches, removes the created directory on failure only when the last started step has settled, and keeps the session lock when a step has not settled; cleanup failure changes the thrown error to `CLEANUP_FAILED` while preserving the primary code as the error code.
- `snapshotRecorded` reads the lineage head before calling `snapshotWorkspace`, then adds a `create` node; if adding fails, it attempts `undoCheckpoint`, which removes the checkpoint only under the session lock and only when `nodeOfCheckpoint` returns `undefined`. `restoreRecorded` returns the restore result with an added warning when the post-restore lineage write fails, rather than throwing for that failure.
- `takeBoundarySnapshot` throws `SCHEMA_INVALID` when `phase`, `label`, or `iteration` fail `isSessionId`, or `receiptDigest` is not 64 lowercase hex. A repeat whose on-disk digest differs from `existing.contentDigest` throws `SCHEMA_INVALID`. When the id already exists and the repeat check passes, it returns `reused: true` without calling `snapshotWorkspace`.
- `acquireSessionLock` retries publication plus takeover at most `LOCK_TAKEOVER_ATTEMPTS` (3) times, then throws `LOCK_CONFLICT`. Takeover proceeds only when boot differs, the pid is not alive, or start ticks differ; unparseable owners and unknown boot or ticks do not satisfy those branches.
- `parseManifest` throws `SCHEMA_INVALID` unless schema is `1` and every entry has a safe relative path, integer mode within `MODE_BITS`, non-negative integer size, and type-consistent fields: files require sha256 and no `linkTarget`, symlinks require `linkTarget` and no sha256, directories require size `0` with neither field.
- `snapshotWorkspace` refuses reserved boundary ids unless `heldByLineage`, runs quota admission planning before copying, compares before/after entries and stamps and throws `LOCK_CONFLICT` on difference, writes the manifest after the copy, and runs `commitEvictions` only after that write. `scanTree` records escaping symlinks and special files as notes instead of throwing for them.
- `BreakGlassStore.load` returns `[]` when the directory or file is absent; `parseState` and `recordOf` throw `SCHEMA_INVALID` on JSON parse failure, wrong version or session, unknown keys, invalid status, grant/kind mismatch, or missing `approvedAt`/`expiresAt` for `active`/`expired` records. `save` writes `{version, sessionId, records}` via `atomicWriteFile` with the observed prior sha256.

Connections

- Checkpoint files depend on `src/session/paths.ts` for directory and file locations, `src/session/workspace-registry.ts` via `verifyWorkspaceEntry`, `src/session/lineage.ts` for `LineageStore` and `checkpointContentDigest`, and `src/core/errors.ts`, `src/core/timeout.ts`, and `src/fs/canonicalize.ts` and `src/fs/root.ts` for typed errors, step bounds, and pinned-root checks.
- `src/session/checkpoint-quota.ts` depends on `src/quotas/inventory.ts`, `src/quotas/snapshot-gate.ts`, `src/quotas/quotas.ts`, `src/audit/log.ts`, and `LineageStore`; `lineageHeldIds` always includes on-disk ids matching the boundary pattern.
- `src/session/clean-room.ts` depends on `src/core/clean-room-receipt.ts` for `CLEAN_ROOM_ISOLATION` and receipt issuance, and on caller-supplied `CleanRoomPorts` for every effect; `src/session/clean-room-stage.ts` calls `exportCheckpointTree` for checkpoint sources and injected `resolve`/`archive` runners plus `extractTar` for ref sources.
- `src/session/break-glass-store.ts` depends on `src/core/break-glass.ts` parsers, `src/fs/atomic-write.ts`, `src/fs/canonicalize.ts`, and `src/fs/root.ts`; `src/session/crew-store.ts` depends on `src/core/crew-contract.ts`, `src/fs/atomic-write.ts`, `src/fs/canonicalize.ts`, and `src/fs/root.ts`.

Review notes

- Check that any change to step bounding in `checkpoint.ts` and `checkpoint-import.ts` keeps cleanup gated on settlement: `quiesce`/`settled` decide whether directories and locks may be touched.
- Check manifest ordering and digest use: `writeManifestBytesDurably` copies bytes unchanged, and `importCheckpoint` returns `checkpointContentDigest` after release; a change to manifest serialization affects both.
- Check `lineageHeldIds` and `refuseReservedBoundaryId` together: a new checkpoint id form or node kind changes which checkpoints `planEvictions` may propose for removal.
- Check `withStartLock` reference counting and `failedReleases` handling: the count is decremented before the file release, and a failed release is recorded and re-checked by `refuseAfterFailedRelease` on the next acquisition.
- Check `restoreRecorded` warning paths and `removePartialCheckpoint` in `checkpoint.ts`: the former does not rethrow lineage failures, the latter removes a checkpoint directory only when `readManifestText` returns `undefined`.

<!-- openwiki:generated -->

## Files

- `src/session/boundary-staleness.ts`
- `src/session/break-glass-store.ts`
- `src/session/checkpoint-export.ts`
- `src/session/checkpoint-import.ts`
- `src/session/checkpoint-lineage.ts`
- `src/session/checkpoint-lock.ts`
- `src/session/checkpoint-manifest.ts`
- `src/session/checkpoint-quota.ts`
- `src/session/checkpoint-recovery.ts`
- `src/session/checkpoint.ts`
- `src/session/clean-room-stage.ts`
- `src/session/clean-room.ts`
- `src/session/crew-store.ts`
