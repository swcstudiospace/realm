<!-- openwiki:v1 {"module":"src/session (4/4)","sourcesHash":"2fa97b143f68cffc95e63180c270cff8d23f7ce0ae29b5d018f7a503ef2310a8","sourceSha":"73a621fadeff0ebe5400751212d5de90b78acb94","sources":["src/session/store.ts","src/session/tar-extract.ts","src/session/warm-pool.ts","src/session/workspace-binding.ts","src/session/workspace-pin.ts","src/session/workspace-registry.ts","src/session/workspace-scan-rules.ts","src/session/worktree-claim.ts","src/session/worktree-registry.ts"]} -->
# src/session (4/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/session` persists session, workspace, worktree, and warm-pool state under a state directory and coordinates exclusive binding, claiming, quarantine, and archive extraction for sessions.

## Interface

`src/session/store.ts` exports `QUARANTINE_RETENTION_MS`, `LoadedSessionRecord`, and `SessionStore` with `save`, `loadWithHash`, `load`, `list`, `quarantine`, `listQuarantined`, `pruneQuarantine`, and `delete`. `src/session/tar-extract.ts` exports `extractTar(archive, destination)`. `src/session/warm-pool.ts` exports `WarmEvictReason`, `WarmPoolEvent`, `WarmAuditHooks`, `WarmSlot`, `WarmFillReport`, `WarmPoolStatus`, `WarmTimer`, `WarmPoolOptions`, `scanWarmSlots`, and `WarmPool` with `slotIds`, `count`, `evictOne`, `adopt`, `status`, `replenish`, `kick`, `start`, and `stop`. `src/session/workspace-binding.ts` exports `bindingRemoval`, `BindingOptions`, `BindingHandle`, `acquireBinding`, `tryAcquireBinding`, `releaseBinding`, and `bindingIsLive`. `src/session/workspace-pin.ts` exports `WorkspacePin`, `workspacePinDirOf`, `writeWorkspacePin`, `removeWorkspacePin`, and `readWorkspacePin`. `src/session/workspace-registry.ts` exports `WorkspaceEntry`, `workspaceRegistryDirOf`, `workspaceEntryOf`, `writeWorkspaceEntry`, `readWorkspaceEntry`, `removeWorkspaceEntry`, `listWorkspaceEntryIds`, and `verifyWorkspaceEntry`. `src/session/workspace-scan-rules.ts` exports `CLEAN_ROOM_STAGE_DIR`, `isExcludedRootEntry`, `ScanNote`, and `noteWarning`. `src/session/worktree-claim.ts` exports `WorktreeClaimOptions`, `WorktreeClaimHandle`, `WorktreeClaimAttempt`, `claimsDirOf`, `claimLockPathOf`, `tryAcquireWorktreeClaim`, `acquireWorktreeClaim`, and `releaseWorktreeClaim`. `src/session/worktree-registry.ts` exports `WorktreeEntry`, `worktreeRegistryDirOf`, `worktreeEntryOf`, `registerWorktreeEntry`, `readWorktreeEntry`, `removeWorktreeEntry`, `listWorktreeEntryIds`, and `verifyWorktreeEntry`. Within the shown code, `writeWorkspacePin` calls `readWorkspacePin`, `registerWorktreeEntry` calls `readWorktreeEntry` and `worktreeEntryOf`, and `WarmPool` calls `scanWarmSlots`.

## Contracts

`SessionStore.save` validates with `validate("sessionRecord", record)` before writing and passes `expectedPriorSha256` to `atomicWriteFile`; `loadWithHash` hashes the text read from the opened descriptor; `parseRecord` throws `SCHEMA_INVALID` for unparseable or invalid records. `orderedFields` writes `realmId`, `sessionId`, optional `graphId`, optional `tenancy`, `workspaceRoot`, `state`, `controlSocketPath`, `containerId` as value or `null`, and optional `generation`. `list` and registry listing functions include only regular `.json` files whose stems pass `isSessionId`, sorted, without parsing. `quarantine` refuses non-file or oversize sources over 1,048,576 bytes, verifies directory and file identities by device and inode, retries destination names up to 100 attempts with `~<​attempt>` suffixes, verifies hashes before unlinking the source by identity, and throws `PATH_ESCAPE`, `LOCK_CONFLICT`, `SCHEMA_INVALID`, or `CLEANUP_FAILED` on the shown mismatch and cleanup paths. `pruneQuarantine` defaults to `QUARANTINE_RETENTION_MS`, bounds entries and time, and reports truncation through `budget.onTruncated`.

`extractTar` accepts only regular files, directories, and symlinks; other type flags throw `POLICY_DENIED`. It rejects absolute paths, empty, `.`, or `..` segments, duplicate names, paths beneath a created symlink, archives over 200,000 entries, and extracted file bytes over 512 MiB. Files are opened with `O_EXCL|O_NOFOLLOW`; directory modes are applied deepest-first as `mode|0o700`.

`WarmPool` requires integer `maxSessions >= 1`. `readSlot` treats wrong schema, mismatched `slotId`, non-safe-integer times, or `readyAtMs <​ createdAtMs` as malformed. `#usable` requires matching `image` and age between -30,000 ms and `policy().maxAgeMs`. `#consume` renames to a `.taken-` name; `ENOENT` returns `false` with audit outcome `LOCK_CONFLICT`.

Binding and claim locks publish a synced temporary file by `linkSync`; `EEXIST` means held. Takeover is capped at 3 attempts and only after `ownerProvablyGone` returns true for differing boot, dead pid, or differing start ticks. Malformed or non-regular lock files throw `LOCK_CONFLICT`. `acquireBinding` throws `TOOL_TIMEOUT` when a positive wait expires and `LOCK_CONFLICT` when `waitMs` is 0; `acquireWorktreeClaim` throws `LOCK_CONFLICT` on expiry. `releaseBinding` returns a result object; `releaseWorktreeClaim` and claim-handle `release` swallow removal errors.

Pins and registry entries enforce exact sorted field sets, `schema: 1`, safe-integer `dev`/`ino`, and derivation via `sessionIdOfWorkspace`; mismatches throw `SCHEMA_INVALID`. Registry and pin directories are checked by `assertPrivateDirectory` for non-symlink directory at `0o700`, throwing `PATH_ESCAPE` or `POLICY_DENIED`.

## Connections

These files import from `../contract/validate.js`, `../core/errors.js`, `../core/timeout.js`, `../fs/atomic-write.js`, `../fs/canonicalize.js`, and `../fs/root.js`. Within `src/session`, they use `./paths.js`, `./prune-stranded.js`, `./checkpoint-lock.js`, and `./proc-identity.js`. They use Node `node:fs`, `node:crypto`, and `node:path`; `tar-extract.ts` also uses `node:fs/promises`.

## Review notes

Check any change to `orderedFields`, pin field sets, or registry field sets against the exact-key comparisons and derivation checks. Check `SessionStore.quarantine` identity-bound unlinks, mode restoration, hash re-reads, and `.prune-*` handling together, since cleanup paths differ for hard-link and `EXDEV` copies. Check `WarmPool.#held`, `#wanted`, and `#trimExcess` against cap accounting through `slotIds`. Note that `workspace-binding.ts` re-proves liveness on cached probes while `worktree-claim.ts` caches the `gone` boolean for an unchanged stat key. Check tar pax handling, duplicate-name rejection, and ancestor-symlink rejection before changing entry ordering.

<!-- openwiki:generated -->

## Files

- `src/session/store.ts`
- `src/session/tar-extract.ts`
- `src/session/warm-pool.ts`
- `src/session/workspace-binding.ts`
- `src/session/workspace-pin.ts`
- `src/session/workspace-registry.ts`
- `src/session/workspace-scan-rules.ts`
- `src/session/worktree-claim.ts`
- `src/session/worktree-registry.ts`
