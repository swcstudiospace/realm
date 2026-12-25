<!-- openwiki:v1 {"module":"src/session (1/4)","sourcesHash":"dde1aec77f29b41cff72af16336474e22609d99e9661ebd3b1227a0bafef3f87","sourceSha":"21168a1ef876ead69cce7ae8c64d695986cf5461","sources":["src/session/boundary-staleness.ts","src/session/break-glass-store.ts","src/session/checkpoint-export.ts","src/session/checkpoint-import.ts","src/session/checkpoint-lineage.ts","src/session/checkpoint-lock.ts","src/session/checkpoint-manifest.ts","src/session/checkpoint-quota.ts","src/session/checkpoint-recovery.ts","src/session/checkpoint.ts","src/session/clean-room-stage.ts","src/session/clean-room.ts","src/session/crew-store.ts"]} -->
# src/session (1/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements session-scoped workspace checkpoints, lineage tracking, locking, auxiliary stores, and clean-room staging.

## Interface

- `src/session/checkpoint.ts`: `snapshotWorkspace`, `restoreWorkspace`, `scanWorkspaceEntries`, `scanTree`, `copyTree`, `sameEntries`, `readCheckpoint`, plus `CheckpointScope`, `SnapshotRequest`, `RestoreRequest`, `CheckpointResult`, `TREE_DIR`.
- `src/session/checkpoint-lineage.ts`: `snapshotRecorded`, `restoreRecorded`, `takeBoundarySnapshot`, plus `BoundaryRequest`/`BoundaryResult`; it calls `boundaryStaleness` on repeats.
- `src/session/boundary-staleness.ts`: `boundaryStaleness` and `Staleness`.
- `src/session/checkpoint-export.ts`: `exportCheckpointTree`; used by `src/session/clean-room-stage.ts`. `src/session/checkpoint-import.ts`: `importCheckpoint`, `removeImportedCheckpoint`, `ImportRequest`.
- `src/session/checkpoint-lock.ts`: `acquireSessionLock`, `releaseSessionLock`, `withStartLock`, `removeSeenLock`, `lockRemoval`. `src/session/checkpoint-manifest.ts`: `parseManifest`, `writeManifestDurably`, `writeManifestBytesDurably`, `syncDirectory`, manifest types/constants. `src/session/checkpoint-quota.ts`: `planEvictions`, `commitEvictions`, `refuseReservedBoundaryId`. `src/session/checkpoint-recovery.ts`: `recoverInterruptedRestores` and work-directory constants.
- `src/session/break-glass-store.ts`: `BreakGlassStore` with `load`, `save`, `sessions`. `src/session/crew-store.ts`: `CrewStore` with `read`, `load`, `write`, `list`, `activeMembers`.
- `src/session/clean-room.ts`: `runCleanRoom`, `CleanRoomRequest`, `CleanRoomPorts`. `src/session/clean-room-stage.ts`: `stageCleanRoom`, `removeStagedTree`, `sweepCleanRoomStages`, `isCleanRoomSource`.

## Contracts

- `src/session/checkpoint.ts` requires the sandbox stopped unless `hot` is set, verifies the pinned workspace before and after copying, and throws `LOCK_CONFLICT` if entries or stamps change during a snapshot. Steps are bounded at 300,000 ms; a step still running keeps the lock and tree for recovery. Restore swaps via backup/stage directories, writes `backed-up` then `committed` markers, and verifies the restored tree against the manifest with `sameEntries`.
- `src/session/checkpoint-manifest.ts` rejects manifests with unsafe relative paths, out-of-range modes/sizes, or type-inconsistent `sha256`/`linkTarget` fields with `SCHEMA_INVALID`. Manifests are written to a temporary file, synced, renamed, then parent directories synced.
- `src/session/checkpoint-lock.ts` publishes the owner record by `linkSync`; takeover only occurs when boot differs, pid is dead, or start ticks differ, otherwise `LOCK_CONFLICT`. Non-regular, unreadable, or unparsable locks are refused, not taken over.
- `src/session/checkpoint-lineage.ts` validates `phase`/`label`/`iteration` and `receiptDigest` format, reuses an existing boundary node only if its on-disk digest still matches, and on lineage-write failure removes a checkpoint this call created only under lock when no node names it. `restoreRecorded` returns warnings instead of undoing a committed restore when lineage append fails.
- `src/session/boundary-staleness.ts` never throws: failures return `stale: undefined` with a coded warning. `src/session/checkpoint-import.ts` and `src/session/checkpoint-export.ts` verify copied trees with `sameEntries` and throw `SCHEMA_INVALID` on mismatch; import reserves the destination directory, refusing `EEXIST` as `SCHEMA_INVALID`, and cleans up only when pending steps have settled.
- `src/session/break-glass-store.ts` and `src/session/crew-store.ts` throw `SCHEMA_INVALID` for malformed JSON, unknown keys, or failed validation rather than returning partial data. `src/session/clean-room.ts` validates argv, timeout, and source shape before auditing or reserving, refuses `gate` with checkpoint sources as `POLICY_DENIED`, and throws `CLEANUP_FAILED` with no receipt if teardown or disposal fails.

## Connections

Depends on `../core/errors.js` (`RealmError`, `makeRealmError`), `../core/timeout.js`, `../fs/canonicalize.js`, `../fs/root.js`, `../fs/atomic-write.js`, `./paths.js` for all on-disk locations, `./lineage.js` for graph state, `../audit/log.js`, `../quotas/*` and `../budgets/snapshot-admission.js` for quota/admission gates, and `./workspace-registry.js`/`./workspace-scan-rules.js` for workspace identity and scan exclusions.

## Review notes

- Check every lock acquisition has a matching release or an explicit stuck-step path that keeps the lock; verify `CLEANUP_FAILED` is surfaced as cause or warning consistently, never silently dropped after a commit.
- Verify manifest-last ordering, directory syncs, and partial-checkpoint removal are preserved in snapshot, import, and recovery changes.
- Confirm new checkpoint ids cannot collide with the reserved `bnd-` prefix enforced in `src/session/checkpoint-quota.ts`, and that eviction still excludes boundary/reset-held checkpoints.
- Test repeat-boundary, concurrent-winner, timed-out-step, and interrupted-restore paths, not only the happy path.
- For clean-room changes, confirm isolation comparison uses the port-returned value, teardown runs on failed open/exec, and no receipt is issued when cleanup is unproven.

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
