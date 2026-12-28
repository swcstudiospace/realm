<!-- openwiki:v1 {"module":"src/session (4/4)","sourcesHash":"d09fd65d1f0fbd7f2ab21a7ccac7ace0f1c1360d84777bfc18cc6caae3ce44d5","sourceSha":"a593606b9042069503935172af870575ec152027","sources":["src/session/store.ts","src/session/tar-extract.ts","src/session/warm-pool.ts","src/session/workspace-binding.ts","src/session/workspace-pin.ts","src/session/workspace-registry.ts","src/session/workspace-scan-rules.ts","src/session/worktree-claim.ts","src/session/worktree-registry.ts"]} -->
# src/session (4/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase persists session-scoped state under a state directory and coordinates workspace identity, cross-process ownership, warm-slot evidence, and bounded archive extraction.

## Interface

- `src/session/store.ts` exports `QUARANTINE_RETENTION_MS`, `LoadedSessionRecord`, and `SessionStore` with `save`, `load`, `loadWithHash`, `list`, `delete`, `quarantine`, `listQuarantined`, and `pruneQuarantine`.
- `src/session/workspace-pin.ts` exports `WorkspacePin`, `workspacePinDirOf`, `writeWorkspacePin`, `readWorkspacePin`, and `removeWorkspacePin`.
- `src/session/workspace-registry.ts` exports `WorkspaceEntry`, `workspaceRegistryDirOf`, `workspaceEntryOf`, `writeWorkspaceEntry`, `readWorkspaceEntry`, `removeWorkspaceEntry`, `listWorkspaceEntryIds`, and `verifyWorkspaceEntry`.
- `src/session/worktree-registry.ts` exports the analogous `WorktreeEntry`, `worktreeRegistryDirOf`, `worktreeEntryOf`, `registerWorktreeEntry`, `readWorktreeEntry`, `removeWorktreeEntry`, `listWorktreeEntryIds`, and `verifyWorktreeEntry`.
- `src/session/workspace-binding.ts` exports `BindingOptions`, `BindingHandle`, `bindingRemoval`, `acquireBinding`, `tryAcquireBinding`, `releaseBinding`, and `bindingIsLive`. `src/session/worktree-claim.ts` exports `claimsDirOf`, `claimLockPathOf`, `tryAcquireWorktreeClaim`, `acquireWorktreeClaim`, and `releaseWorktreeClaim`.
- `src/session/warm-pool.ts` exports `WarmPool`, `scanWarmSlots`, and the `WarmSlot`, `WarmPoolStatus`, `WarmFillReport`, `WarmPoolEvent`, `WarmAuditHooks`, `WarmEvictReason`, `WarmTimer`, and `WarmPoolOptions` types.
- `src/session/tar-extract.ts` exports `extractTar(archive, destination)`. `src/session/workspace-scan-rules.ts` exports `CLEAN_ROOM_STAGE_DIR`, `isExcludedRootEntry`, `ScanNote`, and `noteWarning`.
- No callers outside these files are shown in the provided source.

## Contracts

- `src/session/store.ts` validates records with `validate("sessionRecord", ...)` before writing, writes fields in a fixed order via `orderedFields`, and passes `expectedPriorSha256` to `atomicWriteFile`. `loadWithHash` hashes the exact text read. Listing functions filter by regular file, `.json` suffix, and `isSessionId`, without parsing contents. Quarantine rejects non-directories, symlinks, inode mismatches, and files over 1,048,576 bytes, using `PATH_ESCAPE`, `SCHEMA_INVALID`, `LOCK_CONFLICT`, or `CLEANUP_FAILED` as applicable; `pruneQuarantine` is bounded by entry count, deadline, and `QUARANTINE_RETENTION_MS` by default.
- Pin and registry records require schema `1`, exact field sets, safe-integer `dev`/`ino`, and identity derived from the canonical path; mismatches throw `SCHEMA_INVALID`. Registry directories must be non-symlink directories at mode `0700`, otherwise `PATH_ESCAPE` or `POLICY_DENIED`. Writes use `observeSha256` as the expected prior hash.
- `src/session/worktree-registry.ts` additionally requires normalized absolute paths and non-empty `graphId`/`runtimeId`; re-registering an identical entry returns it, while a different entry for the same id throws `SCHEMA_INVALID`.
- Both lock modules publish a synced temporary owner file with `linkSync`; existing locks yield contention handling, malformed or non-regular locks throw `LOCK_CONFLICT`, and takeover requires differing boot, dead pid, or differing start ticks, capped at three attempts. `src/session/workspace-binding.ts` returns `TOOL_TIMEOUT` only when `waitMs > 0` expires and `LOCK_CONFLICT` when `waitMs` is zero; `src/session/worktree-claim.ts` returns `LOCK_CONFLICT` on expiry in both cases. Binding release returns a result object; claim release swallows removal errors.
- `src/session/warm-pool.ts` accepts slot IDs matching `w[0-9a-f]{12}`, requires `readyAtMs >= createdAtMs`, rejects slots more than 30,000 ms in the future or older than policy `maxAgeMs`, consumes slots by rename to a `.taken-` name, and limits each replenishment to three probe failures with backoff.
- `src/session/tar-extract.ts` accepts only regular files, directories, and symlinks; rejects absolute paths, empty/`.`/`..` segments, duplicate names, paths under created symlinks, unsupported entry types, archives over 200,000 entries, and extracted file content over 512 MiB.

## Connections

- These files depend on `../contract/validate.js` for `SessionRecord`, `Tenancy`, and `WarmPoolPolicy`; `../core/errors.js` for `RealmError` and `makeRealmError`; `../fs/atomic-write.js`, `../fs/canonicalize.js`, and `../fs/root.js` for atomic writes, canonical opens, pinned roots, and directory sync; and `./paths.js`, `./prune-stranded.js`, `./checkpoint-lock.js`, and `./proc-identity.js` within `src/session`.
- `src/session/warm-pool.ts` also uses `../core/timeout.js`. All files otherwise use Node `node:fs`, `node:crypto`, and `node:path` APIs directly.

## Review notes

- Check any change to record field sets, ordering, file locations, or suffix handling against every parser and listing filter in the same file.
- Preserve descriptor-based identity checks (`dev`/`ino`), `O_NOFOLLOW` opens, pinned-directory checks, and identity-bound unlinks in quarantine, prune, locks, and registry code.
- Note the probe-cache difference: `src/session/workspace-binding.ts` re-proves owner liveness on cached hits, while `src/session/worktree-claim.ts` caches the `gone` boolean.
- Verify lock changes still remove temporary files on every exit and keep the three-takeover cap.
- For `src/session/warm-pool.ts`, check that no `await` is introduced between the final `#wanted()` recheck and `#write()`, and that `committed()`/`maxSessions` accounting remains external to the pool.
- For `src/session/tar-extract.ts`, test pax `path`/`linkpath`, checksum and octal failures, duplicate entries, symlinked ancestors, and both size limits.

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
