<!-- openwiki:v1 {"module":"src/session (5/5)","sourcesHash":"5ac2b84f9678e0cd00e155dcfffc9b24c7a268917fb01535979c9f238221d8e2","sourceSha":"7904749970926744c16880c2f8a333ba86f2bfbd","sources":["src/session/workspace-pin.ts","src/session/workspace-registry.ts","src/session/workspace-scan-rules.ts","src/session/worktree-claim.ts","src/session/worktree-registry.ts"]} -->
# src/session (5/5)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase stores per-session and per-worktree state records on disk and provides the cross-process worktree claim lock and workspace scan exclusions.

## Interface

- `src/session/workspace-pin.ts` exports `WorkspacePin`, `workspacePinDirOf`, `writeWorkspacePin`, `removeWorkspacePin`, and `readWorkspacePin`. `writeWorkspacePin` internally calls `readWorkspacePin` before replacing a record.
- `src/session/workspace-registry.ts` exports `WorkspaceEntry`, `workspaceRegistryDirOf`, `workspaceEntryOf`, `writeWorkspaceEntry`, `readWorkspaceEntry`, `removeWorkspaceEntry`, `listWorkspaceEntryIds`, and `verifyWorkspaceEntry`. `writeWorkspaceEntry` builds its value through `workspaceEntryOf`.
- `src/session/worktree-registry.ts` exports `WorktreeEntry`, `worktreeRegistryDirOf`, `worktreeEntryOf`, `registerWorktreeEntry`, `readWorktreeEntry`, `removeWorktreeEntry`, `listWorktreeEntryIds`, and `verifyWorktreeEntry`. `registerWorktreeEntry` builds its value through `worktreeEntryOf` and reads any existing entry through `readWorktreeEntry`.
- `src/session/worktree-claim.ts` exports `WorktreeClaimOptions`, `WorktreeClaimHandle`, `WorktreeClaimAttempt`, `claimsDirOf`, `claimLockPathOf`, `tryAcquireWorktreeClaim`, `acquireWorktreeClaim`, and `releaseWorktreeClaim`. A handle's `release()` calls `releaseWorktreeClaim`.
- `src/session/workspace-scan-rules.ts` exports `CLEAN_ROOM_STAGE_DIR`, `isExcludedRootEntry`, `ScanNote`, and `noteWarning`.
- Callers outside these five files are not shown in the given sources.

## Contracts

- In `src/session/workspace-pin.ts`, a pin has exact sorted fields `dev,ino,realPath,schema,sessionId,workspaceRoot`, `schema` 1, string paths, and safe-integer `dev`/`ino`. Reads throw `SCHEMA_INVALID` on JSON failure, wrong field set or types, mismatched requested id, `workspaceRoot !== realPath`, or `sessionIdOfWorkspace(realPath) !== sessionId`. `writeWorkspacePin` throws `SCHEMA_INVALID` for the same derivation mismatch and observes the prior file hash before reading the prior record, passing it as `expectedPriorSha256` to `atomicWriteFile`. Absent directory or file reads return `null`; `removeWorkspacePin` uses `rmSync(..., {force:true})`.
- In `src/session/workspace-registry.ts`, an entry has exact fields `dev,ino,schema,sessionId,workspaceRoot` with the same type rules. `workspaceEntryOf` and `writeWorkspaceEntry` throw `SCHEMA_INVALID` when the id is not `sessionIdOfWorkspace(pinned.realPath)`. `parseEntry` throws `SCHEMA_INVALID` on malformed JSON, field mismatch, id mismatch, or derivation mismatch. `listWorkspaceEntryIds` returns sorted stems of regular `.json` files passing `isSessionId`, returns `[]` for an absent directory, and throws `SCHEMA_INVALID` when the path exists but is not a directory.
- In `src/session/worktree-registry.ts`, an entry has exact fields `dev,graphId,ino,runtimeId,sandboxName,schema,sessionId,worktreeId,worktreeRoot`. `worktreeEntryOf` derives `worktreeId` and `sessionId` from `sessionIdOfWorkspace(pinned.realPath)` and `sandboxName` from `sandboxNameOfSession`, and throws `SCHEMA_INVALID` for empty or non-string `graphId`/`runtimeId`. `registerWorktreeEntry` throws `SCHEMA_INVALID` for a non-absolute, non-normalized, or trailing-separator path (except `/`), returns an identical existing entry, and throws `SCHEMA_INVALID` without writing when the existing entry differs in any compared field. Reads also require `sessionId === worktreeId` and the derived sandbox name.
- Both registries and the pin module create their directory with mode `0o700` and reject a symlink or non-directory with `PATH_ESCAPE` and any other mode with `POLICY_DENIED` via `lstatSync`. Removal syncs the directory, rethrows `RealmError`, and wraps other failures in `WriteNotAtomicError(true)`. `verifyWorkspaceEntry` and `verifyWorktreeEntry` construct a `PinnedRoot` from the stored root, `dev`, and `ino` and return `verifyPinnedAt(pinned, root)`.
- In `src/session/worktree-claim.ts`, `claimLockPathOf` throws `SCHEMA_INVALID` unless the id matches `/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/`. Publication writes and fsyncs a temp file (`O_EXCL`, mode `0o600`) and uses `linkSync`; `EEXIST` means held, other link errors become `CLEANUP_FAILED`. A non-regular, empty, or malformed lock throws `LOCK_CONFLICT` and is not taken over. Takeover requires boot-id mismatch, dead pid (`ESRCH` from `kill(pid,0)`), or differing start ticks; an unreadable start time counts as live. At most 3 takeovers are attempted before `LOCK_CONFLICT`. `acquireWorktreeClaim` with `waitMs` 0 refuses immediately when held; otherwise it polls with 25ms backoff doubling to a 250ms cap plus up to 20% jitter until its deadline. `probeClaimLock` caches by `dev,ino,mtimeMs,size` and re-reads only on change. `releaseWorktreeClaim` swallows all `unlinkSync` errors.
- In `src/session/workspace-scan-rules.ts`, `isExcludedRootEntry` is true only for `.realm-clean-rooms`. `noteWarning` replaces non-printable-ASCII characters with `?`, truncates the path to 200 characters, and formats `PATH_ESCAPE` and `POLICY_DENIED` notes with fixed descriptive text.

## Connections

- All record modules import `makeRealmError` (and registries also `RealmError`) from `../core/errors.js`, `atomicWriteFile`/`observeSha256` (and registries also `syncDirectory`/`WriteNotAtomicError`) from `../fs/atomic-write.js`, `openCanonical` from `../fs/canonicalize.js`, and `bindRoot`/`PinnedRoot`/`verifyPinnedAt` from `../fs/root.js`.
- The pin, registry, and worktree-registry modules import `recordFileName`, `sessionIdOfWorkspace`, and `isSessionId` from `./paths.js`; `src/session/worktree-registry.ts` also imports `sandboxNameOfSession`.
- `src/session/worktree-claim.ts` imports `errnoOf` and `openVerified` from `../fs/canonicalize.js`, `removeSeenLock` from `./checkpoint-lock.js`, and `currentBootId` and `startTicksOf` from `./proc-identity.js`, plus `randomBytes` from `node:crypto`.
- All modules use `node:fs` synchronously except `acquireWorktreeClaim`, which awaits a `setTimeout` promise.

## Review notes

- Check that exact field-set strings, schema literal 1, safe-integer checks, and every derivation cross-check in `pinFrom`/`entryFrom`/`parseEntry`/`parsePin` stay in sync across the three record modules.
- Check ordering in writes: directory creation and `assertPrivateDirectory` before `bindRoot`, `observeSha256` before the atomic write, and in `writeWorkspacePin` before the prior-record read.
- Check that `listWorkspaceEntryIds` keeps its not-a-directory `SCHEMA_INVALID` branch, which `listWorktreeEntryIds` does not have.
- In `src/session/worktree-claim.ts`, check the takeover cap, the cached-probe invalidation key, temp-file cleanup on every exit (including the published-then-released path when cleanup fails), and that `parseOwner` returning `undefined` always becomes `LOCK_CONFLICT`.
- Check that `registerWorktreeEntry` compares all nine fields for idempotence and that path normalization uses `posix` semantics regardless of host platform.

<!-- openwiki:generated -->

## Files

- `src/session/workspace-pin.ts`
- `src/session/workspace-registry.ts`
- `src/session/workspace-scan-rules.ts`
- `src/session/worktree-claim.ts`
- `src/session/worktree-registry.ts`
