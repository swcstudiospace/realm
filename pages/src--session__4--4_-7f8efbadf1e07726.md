<!-- openwiki:v1 {"module":"src/session (4/4)","sourcesHash":"476a44796ea2c158b818a80a7e2343e131767dfa5c9d8ba41e9401a319e0d302","sourceSha":"4548e97512c28b602bb631fa32869ff9ffa25585","sources":["src/session/workspace-registry.ts","src/session/workspace-scan-rules.ts","src/session/worktree-claim.ts","src/session/worktree-registry.ts"]} -->
# src/session (4/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of `src/session` persists workspace and worktree identities under a state directory, claims worktrees across processes, and defines which workspace entries scans exclude or report.

## Interface

`src/session/workspace-registry.ts` exports `WorkspaceEntry`, `workspaceRegistryDirOf`, `workspaceEntryOf`, `writeWorkspaceEntry`, `readWorkspaceEntry`, `removeWorkspaceEntry`, `listWorkspaceEntryIds`, and `verifyWorkspaceEntry`. Within the given source, `writeWorkspaceEntry` calls `workspaceEntryOf`; no external caller is shown.

`src/session/worktree-registry.ts` exports `WorktreeEntry`, `worktreeRegistryDirOf`, `worktreeEntryOf`, `registerWorktreeEntry`, `readWorktreeEntry`, `removeWorktreeEntry`, `listWorktreeEntryIds`, and `verifyWorktreeEntry`. Within the given source, `registerWorktreeEntry` calls `worktreeEntryOf` and `readWorktreeEntry`; no external caller is shown.

`src/session/worktree-claim.ts` exports `WorktreeClaimOptions`, `WorktreeClaimHandle`, `WorktreeClaimAttempt`, `claimsDirOf`, `claimLockPathOf`, `tryAcquireWorktreeClaim`, `acquireWorktreeClaim`, and `releaseWorktreeClaim`. `tryAcquireWorktreeClaim` and `acquireWorktreeClaim` build handles whose `release()` calls `releaseWorktreeClaim`.

`src/session/workspace-scan-rules.ts` exports `CLEAN_ROOM_STAGE_DIR`, `isExcludedRootEntry`, `ScanNote`, and `noteWarning`; no caller is shown in the given source.

## Contracts

In `src/session/workspace-registry.ts`, entries have schema `1` and exactly the fields `dev,ino,schema,sessionId,workspaceRoot`, with `dev` and `ino` as safe integers. `workspaceEntryOf` and `writeWorkspaceEntry` throw `SCHEMA_INVALID` when `sessionId !== sessionIdOfWorkspace(pinned.realPath)`. `parseEntry` also throws `SCHEMA_INVALID` for unparseable JSON, a mismatched requested id, or a `workspaceRoot` that does not derive the requested id. The registry directory is created with mode `0700`; `assertPrivateDirectory` throws `PATH_ESCAPE` for a symlink or non-directory and `POLICY_DENIED` for any other mode. Reads return `null` for an absent directory or file; `removeWorkspaceEntry` is a no-op for an absent directory and wraps non-`RealmError` `syncDirectory` failures as `WriteNotAtomicError`. `listWorkspaceEntryIds` returns sorted stems of regular `.json` files passing `isSessionId`, without opening files.

In `src/session/worktree-registry.ts`, entries have schema `1` and exactly `dev,graphId,ino,runtimeId,sandboxName,schema,sessionId,worktreeId,worktreeRoot`. `worktreeEntryOf` derives `worktreeId` and `sessionId` from `sessionIdOfWorkspace(pinned.realPath)` and `sandboxName` from `sandboxNameOfSession(worktreeId)`, and throws `SCHEMA_INVALID` for empty or non-string `graphId`/`runtimeId`. `registerWorktreeEntry` throws `SCHEMA_INVALID` for a non-absolute, non-normalized, or trailing-separator `worktreeRoot` (except `/`), returns an identical existing entry, and throws `SCHEMA_INVALID` for a different existing entry. Its directory, read, remove, list, and verify behaviour mirrors the workspace registry.

In `src/session/worktree-claim.ts`, `claimLockPathOf` throws `SCHEMA_INVALID` unless the id matches `^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`. Publication writes a temporary file with `O_EXCL` and mode `0600`, syncs it, then `linkSync`s it; `EEXIST` means held. Empty, malformed, or non-regular lock files throw `LOCK_CONFLICT` and are not taken over. Takeover requires `ownerProvablyGone`: current boot id is `null` or differs, the pid returns `ESRCH` from `kill(pid, 0)`, or a readable start-time differs from the stored text. After 3 takeovers, acquisition throws `LOCK_CONFLICT`. `acquireWorktreeClaim` polls from 25ms doubling to a 250ms cap plus jitter until `Date.now() + waitMs`, then throws `LOCK_CONFLICT`. `releaseWorktreeClaim` catches all `unlinkSync` errors.

In `src/session/workspace-scan-rules.ts`, `isExcludedRootEntry` is true only for `.realm-clean-rooms`. `noteWarning` replaces non-printable-ASCII characters with `?`, truncates the path to 200 characters, and formats `PATH_ESCAPE` and `POLICY_DENIED` notes with different parenthetical text.

## Connections

`src/session/workspace-registry.ts` and `src/session/worktree-registry.ts` depend on `../core/errors.js`, `../fs/atomic-write.js`, `../fs/canonicalize.js`, `../fs/root.js`, and `./paths.js`. `src/session/worktree-claim.ts` depends on `../core/errors.js`, `../fs/canonicalize.js`, and `./proc-identity.js`, plus Node `crypto`, `fs`, and `path`. `src/session/workspace-scan-rules.ts` has no imports in the given source.

## Review notes

Check that any field added to `WorkspaceEntry` or `WorktreeEntry` is also added to the exact sorted field-set string, the type checks in `entryFrom`, and every derivation check in `parseEntry`. Check that registry writes still pass `observeSha256(target)` as `expectedPriorSha256` to `atomicWriteFile` and still validate the `0700` directory before writing. Check that claim changes preserve the 3-takeover limit, the malformed-lock `LOCK_CONFLICT` path, temporary-file cleanup on every exit, and the cached-probe key of `dev`, `ino`, `mtimeMs`, and `size` in `probeClaimLock`. Check that `noteWarning` bounds and sanitisation are not widened without changing its callers' expectations, which are not shown here.

<!-- openwiki:generated -->

## Files

- `src/session/workspace-registry.ts`
- `src/session/workspace-scan-rules.ts`
- `src/session/worktree-claim.ts`
- `src/session/worktree-registry.ts`
