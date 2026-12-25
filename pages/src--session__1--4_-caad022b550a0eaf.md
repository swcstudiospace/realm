<!-- openwiki:v1 {"module":"src/session (1/4)","sourcesHash":"cace55ee92338845e6a6b9a256d1701eb499372f37ece1ab5115bf5ca80a4539","sourceSha":"4548e97512c28b602bb631fa32869ff9ffa25585","sources":["src/session/boundary-staleness.ts","src/session/break-glass-store.ts","src/session/checkpoint-export.ts","src/session/checkpoint-import.ts","src/session/checkpoint-lineage.ts","src/session/checkpoint-lock.ts","src/session/checkpoint-manifest.ts","src/session/checkpoint-quota.ts","src/session/checkpoint.ts","src/session/clean-room-stage.ts","src/session/clean-room.ts","src/session/crew-store.ts"]} -->
# src/session (1/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements session-scoped checkpointing, lineage recording, clean-room staging and execution, and break-glass and crew persistence under a state root.

## Interface

`src/session/checkpoint.ts` exports `snapshotWorkspace`, `restoreWorkspace`, `scanWorkspaceEntries`, `scanTree`, `copyTree`, `sameEntries`, `readCheckpoint`, `TREE_DIR`, and the `CheckpointScope`, `SnapshotRequest`, `RestoreRequest`, `CheckpointResult`, and `SandboxRunning` types. `src/session/checkpoint-lineage.ts` exports `snapshotRecorded`, `restoreRecorded`, and `takeBoundarySnapshot`, which call the checkpoint functions and `boundaryStaleness` from `src/session/boundary-staleness.ts`. `src/session/checkpoint-import.ts` exports `importCheckpoint` and `removeImportedCheckpoint`; `src/session/checkpoint-export.ts` exports `exportCheckpointTree`, called by `stageCleanRoom` in `src/session/clean-room-stage.ts`. `src/session/clean-room.ts` exports `runCleanRoom` with `CleanRoomRequest` and `CleanRoomPorts`. `src/session/checkpoint-lock.ts` exports `acquireSessionLock`, `releaseSessionLock`, `withStartLock`, and `lockRemoval`. `src/session/checkpoint-manifest.ts` exports `parseManifest`, `writeManifestDurably`, and `syncDirectory`. `src/session/checkpoint-quota.ts` exports `refuseReservedBoundaryId`, `planEvictions`, and `commitEvictions`. `src/session/break-glass-store.ts` exports `BreakGlassStore` (`load`, `save`, `sessions`); `src/session/crew-store.ts` exports `CrewStore` (`read`, `write`, `list`, `activeMembers`).

## Contracts

`parseManifest` in `src/session/checkpoint-manifest.ts` rejects invalid JSON, wrong schema, unsafe relative paths, out-of-range modes or sizes, and type-inconsistent `sha256`/`linkTarget` fields with `SCHEMA_INVALID`. `readCheckpoint` also requires a `tree` directory. Snapshots and restores in `src/session/checkpoint.ts` acquire the session lock, reject a state root inside the workspace root with `POLICY_DENIED`, treat a running sandbox as `LOCK_CONFLICT` unless `hot` is set, and bound steps at 300,000 ms with `TOOL_TIMEOUT`; a snapshot whose before/after entries or stamps differ is `LOCK_CONFLICT`. `src/session/checkpoint-lock.ts` publishes the lock by linking a synced temporary owner file, retries takeover at most three times, and takes over only when boot id differs, the pid is dead, or start ticks differ; otherwise `LOCK_CONFLICT`. `releaseSessionLock` returns `CLEANUP_FAILED` instead of throwing, treating `ENOENT` as success. In `src/session/checkpoint-lineage.ts`, `takeBoundarySnapshot` validates phase/label/iteration and `receiptDigest` format, returns an existing boundary node only when the on-disk digest still matches, and reports staleness as data; `restoreRecorded` returns lineage failures as warnings after a committed restore, while `snapshotRecorded` removes a newly committed checkpoint whose node write failed only under the lock and only when no node names it. `src/session/break-glass-store.ts` and `src/session/crew-store.ts` reject unparseable or structurally invalid records with `SCHEMA_INVALID`; `CrewStore.activeMembers` also throws when any record is unreadable. `src/session/clean-room.ts` rejects malformed requests with `SCHEMA_INVALID`, gate mode with a non-ref source with `POLICY_DENIED`, and mismatched isolation with `POLICY_DENIED`; teardown failure yields `CLEANUP_FAILED` and no receipt.

## Connections

These files depend on `src/core/errors.ts` for `RealmError`/`makeRealmError` and error codes, `src/core/timeout.ts` for step bounds, `src/session/paths.ts` for state-root layout, `src/session/lineage.ts` for the lineage graph and content digests, `src/session/workspace-registry.ts` and `src/fs/root.ts` for pinned workspace roots, `src/fs/canonicalize.ts` and `src/fs/atomic-write.ts` for verified opens and atomic writes, `src/quotas/*` and `src/budgets/snapshot-admission.ts` for quota and admission gates, `src/audit/log.ts` for audit lines, `src/session/workspace-scan-rules.ts` for scan exclusions, `src/session/tar-extract.ts` for git-archive extraction, and `src/core/clean-room-receipt.ts`, `src/core/break-glass.ts`, and `src/core/crew-contract.ts` for record shapes.

## Review notes

Check lock acquisition/release pairing on every error path in `src/session/checkpoint.ts`, `src/session/checkpoint-import.ts`, and `src/session/checkpoint-lineage.ts`, especially when a bounded step is still running. Check that manifest writes remain last and durable in `src/session/checkpoint-manifest.ts`, that reserved `bnd-` ids stay refused for non-lineage creates in `src/session/checkpoint-quota.ts`, and that evictions still run only after commit. Check strict parsers in `src/session/break-glass-store.ts`, `src/session/crew-store.ts`, and `src/session/checkpoint-manifest.ts` against new record fields. Check timeout, cleanup, and late-stage disposal paths in `src/session/clean-room.ts` and `src/session/clean-room-stage.ts`, and isolation comparison against the port's returned value rather than the requested constant.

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
- `src/session/checkpoint.ts`
- `src/session/clean-room-stage.ts`
- `src/session/clean-room.ts`
- `src/session/crew-store.ts`
