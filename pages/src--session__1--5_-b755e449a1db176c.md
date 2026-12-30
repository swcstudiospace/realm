<!-- openwiki:v1 {"module":"src/session (1/5)","sourcesHash":"77d552cf9a951c21d6027711c1c798f472a0f35b5c5bd34a18b4798a1bf3646c","sourceSha":"7904749970926744c16880c2f8a333ba86f2bfbd","sources":["src/session/boundary-staleness.ts","src/session/break-glass-store.ts","src/session/checkpoint-export.ts","src/session/checkpoint-import.ts","src/session/checkpoint-lineage.ts","src/session/checkpoint-lock.ts","src/session/checkpoint-manifest.ts","src/session/checkpoint-quota.ts","src/session/checkpoint-recovery.ts","src/session/checkpoint.ts","src/session/clean-room-stage.ts","src/session/clean-room.ts","src/session/continuum/phase-state.machine.mjs","src/session/crew-store.ts"]} -->
# src/session (1/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides session-scoped workspace checkpointing, lineage recording, locking, ancillary record stores, and clean-room staging and verification.

## Interface

- `src/session/checkpoint.ts`: `snapshotWorkspace`, `restoreWorkspace`, `scanWorkspaceEntries`, `scanTree`, `copyTree`, `sameEntries`, `readCheckpoint`, plus `CheckpointScope`, `SnapshotRequest`, `RestoreRequest`, `CheckpointResult`, `CHECKPOINT_OP_TIMEOUT_MS`, and `TREE_DIR`.
- `src/session/checkpoint-lineage.ts`: `snapshotRecorded`, `restoreRecorded`, `takeBoundarySnapshot`, plus `SnapshotRecordRequest`, `RestoreRecordRequest`, `BoundaryRequest`, and `BoundaryResult`; internally calls the checkpoint functions above and `boundaryStaleness`.
- `src/session/boundary-staleness.ts`: `boundaryStaleness` and `Staleness`, called only by `takeBoundarySnapshot` in the sources shown.
- `src/session/checkpoint-export.ts`: `exportCheckpointTree`; `src/session/checkpoint-import.ts`: `importCheckpoint`, `removeImportedCheckpoint`, and `ImportRequest`. `stageCleanRoom` calls `exportCheckpointTree` for checkpoint sources.
- `src/session/checkpoint-lock.ts`: `acquireSessionLock`, `releaseSessionLock`, `withStartLock`, `removeSeenLock`, and the test seam `lockRemoval`; used by checkpoint, import, and lineage code shown.
- `src/session/checkpoint-manifest.ts`: `parseManifest`, `syncDirectory`, `writeManifestDurably`, `writeManifestBytesDurably`, `ManifestEntry`, `CheckpointManifest`, and manifest constants; `src/session/checkpoint-quota.ts`: `planEvictions`, `commitEvictions`, `refuseReservedBoundaryId`, and boundary-id constants; `src/session/checkpoint-recovery.ts`: `recoverInterruptedRestores`, `RestoreRecovery`, and work-directory constants.
- `src/session/break-glass-store.ts`: `BreakGlassStore` with `load`, `save`, and `sessions`; `src/session/crew-store.ts`: `CrewStore` with `read`, `load`, `write`, `list`, and `activeMembers`, plus `CrewRecordListing`.
- `src/session/clean-room-stage.ts`: `isCleanRoomSource`, `stageCleanRoom`, `removeStagedTree`, `sweepCleanRoomStages`, `CleanRoomSource`, `StagedCleanRoom`, and `StageDeps`; `src/session/clean-room.ts`: `runCleanRoom`, `CleanRoomRequest`, and `CleanRoomPorts`, which delegates all effects to supplied ports.
- `src/session/continuum/phase-state.machine.mjs`: `phaseStateMachine` and `PHASE_MACHINE_VERSION`, an XState machine with states `proposed`, `active`, `gated`, `held`, and final `landed`.

## Contracts

- `src/session/checkpoint-manifest.ts` rejects manifests that are not schema `1`, entries with unsafe relative paths, out-of-range modes or sizes, files without a lowercase SHA-256 hex digest, symlinks without a target, or directories with nonzero size, all as `SCHEMA_INVALID`.
- `src/session/checkpoint.ts` refuses a state root inside the workspace root with `POLICY_DENIED`, reserves a checkpoint directory by non-recursive `mkdir` (`EEXIST` becomes `SCHEMA_INVALID`), and compares before/after entries and stamps, throwing `LOCK_CONFLICT` on change. Steps run through `withTimeout` at `CHECKPOINT_OP_TIMEOUT_MS`; cleanup waits for the latest step before touching trees or the lock.
- `src/session/checkpoint-lock.ts` publishes the owner record via a synced temporary file and `linkSync`; takeover is attempted at most three times and only when boot differs, the pid is dead, or start ticks differ, otherwise `LOCK_CONFLICT`. Non-regular, unreadable, or unparsable locks are refused rather than taken over.
- `src/session/boundary-staleness.ts` never throws: failures return `stale: undefined` with a warning prefixed by the `RealmError` code or `SCHEMA_INVALID`.
- `src/session/checkpoint-lineage.ts` validates phase, label, and iteration with `isSessionId` and `receiptDigest` as 64-char hex, else `SCHEMA_INVALID`. A repeat boundary whose on-disk digest differs from the recorded `contentDigest` is `SCHEMA_INVALID`. `restoreRecorded` returns warnings instead of throwing when lineage append fails after a successful restore.
- `src/session/break-glass-store.ts` rejects files with wrong version, session id, unknown keys, invalid status transitions, or grant/kind mismatch as `SCHEMA_INVALID`; `src/session/crew-store.ts` rejects invalid crew ids and unverifiable records as `SCHEMA_INVALID`, and lists unreadable records by id rather than omitting them.
- `src/session/clean-room.ts` rejects invalid sources, timeouts outside 1–30000 ms, empty or oversized argv, and malformed builder claims as `SCHEMA_INVALID`; `gate` with a non-ref source is `POLICY_DENIED`. Isolation mismatch after `open` is `POLICY_DENIED`, and any teardown or dispose failure becomes `CLEANUP_FAILED` with no receipt returned.

## Connections

These files depend on `../core/errors.js` for `RealmError` and error codes, `../core/timeout.js` for bounded steps, `../fs/canonicalize.js`, `../fs/root.js`, and `../fs/atomic-write.js` for path and write primitives, and `./paths.js` for state-directory layout. Checkpoint code additionally uses `../quotas/*`, `../budgets/snapshot-admission.js`, `../audit/log.js`, and `./workspace-registry.js`, `./workspace-scan-rules.js`, `./lineage.js`, and `./pairs.js`. Clean-room code uses `../core/clean-room-receipt.js` and `./tar-extract.js`. The phase machine depends only on `xstate`.

## Review notes

Check that manifest writes remain last and durable, that every lock acquisition has a release or a stuck-step path that retains the lock, and that `quiesce`/`settled` logic is preserved when adding steps. Verify quota evictions still run only after commit, reserved boundary ids remain refused for non-lineage creates, and partial-checkpoint removal still runs under the lock. For stores, confirm strict key/status validation, directory mode checks, and compare-and-swap via `expectedPriorSha256` are not weakened. For clean rooms, confirm teardown runs on open, exec, and stage-timeout paths and that receipts carry the port-reported isolation and resolved commit.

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
- `src/session/continuum/phase-state.machine.mjs`
- `src/session/crew-store.ts`
