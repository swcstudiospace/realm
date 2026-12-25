<!-- openwiki:v1 {"module":"src/session (4/4)","sourcesHash":"a3420fcef905fddbf39fe616bdb523f503b9f1e0f7cc29ded0fb26b6f7978c08","sourceSha":"21168a1ef876ead69cce7ae8c64d695986cf5461","sources":["src/session/workspace-binding.ts","src/session/workspace-pin.ts","src/session/workspace-registry.ts","src/session/workspace-scan-rules.ts","src/session/worktree-claim.ts","src/session/worktree-registry.ts"]} -->
# src/session (4/4)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module persists workspace and worktree identity under a state directory and arbitrates which live process binds a workspace or claims a worktree.

## Interface

- `src/session/workspace-binding.ts`: `acquireBinding(stateDir, sessionId, BindingOptions)` returns `BindingHandle` asynchronously; `tryAcquireBinding` returns `BindingHandle | undefined` without waiting; `releaseBinding(lockPath)` returns `{ok:true} | {ok:false, error}`; `bindingIsLive(lockPath)` returns `boolean`; `bindingRemoval` is a mutable `{unlink}` object used by `releaseBinding`. `BindingOptions` carries `waitMs`, `dev`, and `ino`.
- `src/session/workspace-pin.ts`: `workspacePinDirOf`, `writeWorkspacePin(stateDir, pinned, sessionId)`, `readWorkspacePin` returning `WorkspacePin | null`, and `removeWorkspacePin`.
- `src/session/workspace-registry.ts`: `workspaceRegistryDirOf`, `workspaceEntryOf(pinned, sessionId)`, `writeWorkspaceEntry`, `readWorkspaceEntry` returning `WorkspaceEntry | null`, `removeWorkspaceEntry`, `listWorkspaceEntryIds`, and `verifyWorkspaceEntry`.
- `src/session/worktree-claim.ts`: `claimsDirOf`, `claimLockPathOf`, `tryAcquireWorktreeClaim` returning `WorktreeClaimAttempt` (`acquired` with handle, or `held`), `acquireWorktreeClaim`, and `releaseWorktreeClaim(lockPath): void`. `claimLockPathOf` and both acquire functions reject ids outside `/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/` with `SCHEMA_INVALID`.
- `src/session/worktree-registry.ts`: `worktreeRegistryDirOf`, `worktreeEntryOf(pinned, graphId, runtimeId)`, `registerWorktreeEntry`, `readWorktreeEntry` returning `WorktreeEntry | null`, `removeWorktreeEntry`, `listWorktreeEntryIds`, and `verifyWorktreeEntry`.
- `src/session/workspace-scan-rules.ts`: constant `CLEAN_ROOM_STAGE_DIR` (`".realm-clean-rooms"`), `isExcludedRootEntry(name)`, interface `ScanNote` (`path`, `code: "PATH_ESCAPE" | "POLICY_DENIED"`), and `noteWarning(note)`.

## Contracts

- Both lock files in `src/session/workspace-binding.ts` and `src/session/worktree-claim.ts` are created by writing and `fsyncSync`-ing a temporary file in the lock directory (mode `0o600`, directory `0o700`) then `linkSync` to the lock path; `EEXIST` from `linkSync` means held, other `linkSync` errors become `CLEANUP_FAILED`. Owner records are schema `1` JSON with `pid`, `startTicks` as string, `bootId`, and the session or worktree id; binding records also carry `dev`/`ino`.
- An owner is treated as gone only when `currentBootId()` is `null` or differs from the record, `process.kill(pid, 0)` raises `ESRCH`, or `startTicksOf(pid)` is defined and differs. `EPERM` and unreadable start times count as live. Non-regular, empty, or malformed lock files throw `LOCK_CONFLICT` from the read/parse paths and are not taken over; takeover is capped at 3 attempts (`LOCK_TAKEOVER_ATTEMPTS` / `CLAIM_TAKEOVER_ATTEMPTS`) before `LOCK_CONFLICT`.
- `acquireBinding` queues per lock path on an in-process FIFO chain held for the whole wait; with `waitMs <​= 0` it throws `LOCK_CONFLICT` at the deadline, with `waitMs > 0` an expired wait throws `TOOL_TIMEOUT`. `acquireWorktreeClaim` defaults `waitMs` to `0` and throws `LOCK_CONFLICT` on expiry in both cases. Both poll with exponential backoff from 25ms to 250ms plus up to 20% jitter, preparing one synced temp file before the loop and probing by `lstatSync` first. In `src/session/workspace-binding.ts`, a cached probe re-runs `ownerProvablyGone` on every poll; in `src/session/worktree-claim.ts`, a cached probe reuses its stored `gone` verdict until the stat key (`dev`, `ino`, `mtimeMs`, `size`) changes.
- Temp-file removal failure is returned/thrown as `CLEANUP_FAILED`; if the lock was published, the lock is released first. `releaseBinding` maps `ENOENT` to `{ok:true}` and other unlink errors to `{ok:false, error: CLEANUP_FAILED}`. `releaseWorktreeClaim` catches and discards all unlink errors.
- `src/session/workspace-pin.ts`, `src/session/workspace-registry.ts`, and `src/session/worktree-registry.ts` require directories that are non-symlink directories at mode `0o700` (`PATH_ESCAPE` if not a real directory, `POLICY_DENIED` on mode mismatch) and write via `atomicWriteFile` with `expectedPriorSha256: observeSha256(target)`. Stored JSON must have exactly the sorted field set and types checked in `pinFrom`/`entryFrom` (schema `1`, `Number.isSafeInteger` for `dev`/`ino`), otherwise `SCHEMA_INVALID`. Pin and registry records additionally require the session/worktree id to equal `sessionIdOfWorkspace` of the stored path, pin records require `workspaceRoot === realPath`, and worktree entries require `sessionId === worktreeId` and `sandboxName === sandboxNameOfSession(worktreeId)`.
- absent pin/entry files read as `null` and absent directories read as `null`/`[]`. `removeWorkspacePin` uses `rmSync(..., {force:true})` with no existence check on the directory; `removeWorkspaceEntry` and `removeWorktreeEntry` `rmSync` with `force:true` then `syncDirectory`, wrapping non-`RealmError` failures in `WriteNotAtomicError(true)`. `registerWorktreeEntry` requires a normalized absolute path (POSIX normalize equals input, no trailing `/` except root) and non-empty `graphId`/`runtimeId`, returns an existing identical entry unchanged, and throws `SCHEMA_INVALID` for a differing entry under the same id.
- `noteWarning` in `src/session/workspace-scan-rules.ts` replaces non-printable ASCII with `?`, truncates the path to 200 characters, and formats `${code}: ${path} (${what})` where `what` differs by code. `isExcludedRootEntry` matches only the exact name `.realm-clean-rooms`.

## Connections

- All files import `makeRealmError` (and `RealmError` where caught) from `../core/errors.js`.
- `src/session/workspace-binding.ts` and `src/session/worktree-claim.ts` depend on `../fs/canonicalize.js` (`errnoOf`, `openVerified`), `./checkpoint-lock.js` (`removeSeenLock`), `./proc-identity.js` (`currentBootId`, `startTicksOf`), `node:crypto`, `node:fs`, and `node:path`; the binding also uses `./paths.js` (`bindingsDirOf`, `bindingLockPathOf`).
- The pin and registries depend on `../fs/atomic-write.js` (`atomicWriteFile`, `observeSha256`, plus `syncDirectory`/`WriteNotAtomicError` in the registries), `../fs/canonicalize.js` (`openCanonical`), `../fs/root.js` (`bindRoot`, `PinnedRoot`, `verifyPinnedAt`), and `./paths.js` (`recordFileName`, `isSessionId`, `sessionIdOfWorkspace`, `sandboxNameOfSession`).
- `src/session/workspace-scan-rules.ts` has no imports.

## Review notes

- Check any change to record fields against all three places that must agree: the record constructor, the exact sorted field string, and `parseOwner`/`pinFrom`/`entryFrom`.
- Check divergence between the two lock implementations deliberately, especially wait-expiry error (`TOOL_TIMEOUT` vs `LOCK_CONFLICT`), cached-probe liveness re-checking, FIFO queueing (binding only), and `release` throwing versus returning versus swallowing.
- Check takeover paths still capture the inode before reading the owner (`lstatSync` then `removeSeenLock(lockPath, ino)`) and that new error paths still remove the temp file and release a lock published by the same call.
- Check that list functions still filter only by regular file, `.json` suffix, and `isSessionId` without opening files, and that `verifyWorkspaceEntry`/`verifyWorktreeEntry` still route through `verifyPinnedAt`.

<!-- openwiki:generated -->

## Files

- `src/session/workspace-binding.ts`
- `src/session/workspace-pin.ts`
- `src/session/workspace-registry.ts`
- `src/session/workspace-scan-rules.ts`
- `src/session/worktree-claim.ts`
- `src/session/worktree-registry.ts`
