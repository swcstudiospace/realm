// Workspace checkpoints (RES-04, D19-6). A checkpoint is a full copy of a workspace tree plus a manifest.json that
// records, for each entry, its relative path, type, mode, size, link target (links) and sha256 (files). The manifest
// is the content identity. A snapshot is also refused when any entry's device, inode, size, mtime or ctime changed
// between the scan before the copy and the scan after it, so a host writer that changes and reverts a file during the
// copy is seen. The stamps are never stored: restored files get new inodes.
//
// The workspace is identified by the session's registry entry (workspace-registry.ts). The entry is the scope's, and the
// caller supplies it: a registered project's stored entry, or for a project stopped with realm down, an entry pinned in
// memory by the CLI. Its directory is verified against that identity before the copy, after it, and before any move.
//
// Cross-process lock. Every public operation takes the session lock first (checkpoint-lock.ts): a file, `.lock`, in the
// session's checkpoint directory. It is published whole, so it is never seen empty. Its content records the owner: pid,
// start time in clock ticks and the boot id. A lock is taken over only when its owner is provably gone (the pid is not
// alive, its start time differs, or the boot differs). A live or unprovable owner keeps the lock, and the operation is
// refused with LOCK_CONFLICT. Under the lock the operation recovers leftover work directories, removes any partial
// checkpoint (a directory with no manifest), then runs, then releases the lock. The sweep never runs without the lock.
//
// A step still running past its bound keeps the lock, the tree and the work directory for recovery. Cleanup waits for
// that step under the bound and never acts while the step may still write.
//
// A restore keeps the workspace root directory (its device and inode never change), moves the root's entries aside into
// a backup, writes a backed-up marker, moves the staged entries in, writes a committed marker, and deletes the backup. A
// crash before the committed marker is undone by recovery. Without the backed-up marker, recovery moves the backup's
// originals back. With it, every root entry is a staged entry, so recovery sets those aside before the originals return.
//
// Durability. A snapshot syncs every copied file and directory before it publishes the manifest, and the manifest is
// published whole (checkpoint-manifest.ts), so a crash leaves a checkpoint with no manifest, which recovery removes, or a
// complete one. The restore commit marker is synced like the backed-up marker.
//
// A stop-free snapshot (`hot`, the boundary snapshot of a live session) skips the stopped-sandbox proof and the recovery of a
// crashed restore (which moves entries in the workspace, so it needs a stopped sandbox). Its consistency is the stamp check
// above: a copy during which any entry changed is refused LOCK_CONFLICT, so a snapshot that commits is of a tree no writer
// touched.
//
// What a scan does not capture (workspace-scan-rules.ts): an escaping symlink is recorded as a link and a special file is
// skipped, each reported as a warning; the clean-room staging directory at the root is left out. None of them refuses.
//
// Documented limits: a hard link becomes a separate file. Content is not filtered, so the state root must lie outside
// the workspace root; a root that holds the state directory is refused. A lock file that is not a regular file, empty or
// unreadable is refused, not taken over, so it needs manual removal.

import { createHash, randomBytes } from "node:crypto";
import type { AuditTenancy } from "../audit/log.js";
import { recordPair } from "./pairs.js";
import {
  type BigIntStats,
  type Stats,
  closeSync,
  constants,
  createReadStream,
  fstatSync,
  openSync,
} from "node:fs";
import {
  type FileHandle,
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { type ErrorCode, makeRealmError, RealmError } from "../core/errors.js";
import { withTimeout } from "../core/timeout.js";
import { errnoOf, verifyDescriptor } from "../fs/canonicalize.js";
import { isInsideRoot, type PinnedRoot, verifyPinnedAt } from "../fs/root.js";
import { acquireSessionLock, releaseSessionLock } from "./checkpoint-lock.js";
import { checkpointDirOf, checkpointSessionDirOf, checkpointsDirOf } from "./paths.js";
import type { QuotaLimits } from "../quotas/quotas.js";
import type { SnapshotAdmission } from "../budgets/snapshot-admission.js";
import { type Bound, commitEvictions, planEvictions, refuseReservedBoundaryId } from "./checkpoint-quota.js";
import {
  type CheckpointManifest,
  type ManifestEntry,
  MANIFEST_FILE,
  MANIFEST_SCHEMA,
  MODE_BITS,
  parseManifest,
  syncDirectory,
  writeManifestDurably,
} from "./checkpoint-manifest.js";
import { verifyWorkspaceEntry, type WorkspaceEntry } from "./workspace-registry.js";
import { isExcludedRootEntry, noteWarning, type ScanNote } from "./workspace-scan-rules.js";

// Each copy, scan and move runs under this bound. A workspace tree can be large, so a copy of it on a loaded disk can
// take minutes; five minutes allows that. A hung filesystem call still fails the operation rather than holding the
// sandbox's stop open indefinitely.
const CHECKPOINT_OP_TIMEOUT_MS = 300_000;
const PRIVATE_DIR_MODE = 0o700;
const COPY_FILE_MODE = 0o600;
export const TREE_DIR = "tree";
const STAGE_DIR = "stage";
const BACKUP_DIR = "backup";
const COMMITTED_FILE = "committed";
const BACKED_UP_FILE = "backed-up";
const WORK_DIR_PREFIX = ".restore-";

// The result of a committed operation. A cleanup that failed after the commit is a warning, one per failure, naming the
// stable code and the path. It is empty when every cleanup succeeded.
export interface CheckpointResult {
  readonly manifest: CheckpointManifest;
  readonly warnings: readonly string[];
}

// Answers whether the sandbox that owns the session is running. It is called under the lock, before the first copy or
// move, and again after the copy or restore. A predicate that throws leaves the state unknown, so the operation is refused.
export type SandboxRunning = (sessionId: string) => boolean | Promise<boolean>;

// The workspace an operation runs against. Its registry entry verifies the directory before the copy, after it, and before
// any move. The session id comes from the entry, and the sandbox predicate is asked before every copy and move.
export interface CheckpointScope {
  readonly entry: WorkspaceEntry;
  readonly stateRoot: string;
  readonly sandboxRunning: SandboxRunning;
}

export type SnapshotRequest = CheckpointScope & {
  readonly checkpointId: string;
  // Quota caps for the create (Phase 62). Absent, the create runs as before with no quota gate.
  readonly quota?: QuotaLimits;
  // The create is a phase-boundary or pre-reset snapshot (takeBoundarySnapshot), which the lineage holds once its node is
  // written: the quota gate admits it only while the held checkpoints leave room for evictable ones.
  readonly heldByLineage?: boolean;
  // The disk-budget admission (E15): called after the workspace scan and before the first copied byte with the bytes the
  // snapshot is about to add. A rejection (BUDGET_EXCEEDED) refuses the create and removes its reservation.
  readonly admit?: SnapshotAdmission;
  // A stop-free snapshot: the stopped-sandbox proof and the crash recovery are skipped (see the module comment). Only the
  // boundary snapshot of a live session asks for it.
  readonly hot?: boolean;
  // The checkpoint pair (R5, Phase 81): the Substrate checkpoint id this snapshot pairs with,
  // with the graph/tenancy the host supplies. Recorded only on the commit path, so a snapshot
  // the quota gate refuses never pairs (D81-4).
  readonly pair?: { readonly substrateCheckpointId: string; readonly graphId?: string; readonly tenancy?: AuditTenancy };
};

export type RestoreRequest = CheckpointScope & {
  readonly checkpointId: string;
  // Test seam. Awaited inside the bounded step of each move, before its rename. A throw aborts the restore, and the tree is
  // rolled back. A promise that never settles hits the step bound.
  readonly beforeMove?: (entryName: string) => void | Promise<void>;
  // Test seam. Removes the work directory after the commit, in place of rm. A rejection is reported as a warning.
  readonly removeWorkDir?: (workDir: string) => Promise<void>;
};

// The step most recently started, and whether a step has run past its bound and is still running. A failure can leave a
// step running after its bound has expired, so cleanup waits for it, under the same bound, before it touches the tree, the
// work directory or the lock. A wait that expires leaves the operation stuck: cleanup then keeps everything for recovery.
interface Steps {
  pending: Promise<unknown> | undefined;
  stuck: boolean;
}

// The names moved aside and moved in, in order. A name is logged before its move starts, so rollback can find a move
// that completed after its bound expired. Rollback moves back only the entries that are actually present.
interface MovedNames {
  readonly movedOut: string[];
  readonly movedIn: string[];
}

// A scan of a tree. The stamps hold, per relative path, the device, inode, size, mtime and ctime. The root is "".
interface Scan {
  readonly entries: ManifestEntry[];
  readonly stamps: Map<string, string>;
  // The entries the scan reported instead of refusing (workspace-scan-rules.ts).
  readonly notes: ScanNote[];
}

export async function snapshotWorkspace(request: SnapshotRequest): Promise<CheckpointResult> {
  try {
    return await takeSnapshot(request);
  } catch (error) {
    throw asRealmError(error, "WRITE_NOT_ATOMIC");
  }
}

export async function restoreWorkspace(request: RestoreRequest): Promise<CheckpointResult> {
  try {
    return await restoreFromCheckpoint(request);
  } catch (error) {
    throw asRealmError(error, "WRITE_NOT_ATOMIC");
  }
}

// The manifest entries a snapshot of the workspace would record, read without copying or writing anything: the content
// identity the Great Reset (src/session/reset-inventory.ts) compares with a checkpoint's manifest.
export async function scanWorkspaceEntries(pinned: PinnedRoot): Promise<readonly ManifestEntry[]> {
  return (await withTimeout(scanTree(pinned.realPath, pinned), CHECKPOINT_OP_TIMEOUT_MS, "TOOL_TIMEOUT")).entries;
}

// The workspace an operation runs against, resolved once from its scope's entry.
interface Workspace {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly pinned: PinnedRoot;
  readonly sandboxRunning: SandboxRunning;
  // True for a stop-free snapshot: the operation does not require the sandbox to be stopped.
  readonly hot: boolean;
}

function resolveWorkspace(scope: CheckpointScope, hot = false): Workspace {
  return {
    sessionId: scope.entry.sessionId,
    workspaceRoot: scope.entry.workspaceRoot,
    pinned: verifyWorkspaceEntry(scope.entry),
    sandboxRunning: scope.sandboxRunning,
    hot,
  };
}

async function takeSnapshot(request: SnapshotRequest): Promise<CheckpointResult> {
  const { stateRoot } = request;
  refuseReservedBoundaryId(request.checkpointId, request.heldByLineage === true);
  const workspace = resolveWorkspace(request, request.hot === true);
  const checkpointDir = checkpointDirOf(stateRoot, workspace.sessionId, request.checkpointId);
  await refuseStateInsideRoot(workspace.pinned, stateRoot);
  await ensureSessionDir(stateRoot, workspace.sessionId);
  const lockPath = acquireSessionLock(checkpointSessionDirOf(stateRoot, workspace.sessionId));
  const steps: Steps = { pending: undefined, stuck: false };
  return settleUnderLock(lockPath, steps, () =>
    snapshotLocked(stateRoot, workspace, checkpointDir, steps, request),
  );
}

async function snapshotLocked(stateRoot: string, workspace: Workspace, checkpointDir: string, steps: Steps, request: SnapshotRequest): Promise<CheckpointResult> {
  const { quota, pair, admit, heldByLineage = false, checkpointId: realmSnapshotId } = request;
  const { pinned, sessionId, workspaceRoot, sandboxRunning } = workspace;
  await requireSandboxStopped(sandboxRunning, sessionId);
  await recoverSession(stateRoot, sessionId, pinned, workspaceRoot, steps);
async function snapshotLocked(
  stateRoot: string,
  workspace: Workspace,
  checkpointDir: string,
  steps: Steps,
  quota: QuotaLimits | undefined,
  heldByLineage: boolean,
  pair: { readonly substrateCheckpointId: string; readonly graphId?: string; readonly tenancy?: AuditTenancy } | undefined,
  realmSnapshotId: string,
): Promise<CheckpointResult> {
  const { pinned, sessionId, workspaceRoot, sandboxRunning, hot } = workspace;
  if (hot) {
    // Recovery moves entries in the workspace, so a stop-free snapshot refuses while a crashed restore is unrecovered.
    await refuseUnrecoveredRestore(stateRoot, sessionId);
  } else {
    await requireSandboxStopped(sandboxRunning, sessionId);
    await recoverSession(stateRoot, sessionId, pinned, workspaceRoot, steps);
  }
  await removePartialCheckpoint(checkpointDir);
  // The reservation runs outside the try below: a collision must not remove the checkpoint that already holds the id.
  await reserveCheckpointDir(checkpointDir);
  let evictions: readonly string[] = [];
  let manifest: CheckpointManifest;
  let scanNotes: readonly ScanNote[] = [];
  try {
    const before = await bounded(steps, scanTree(pinned.realPath, pinned));
    const newBytes = before.entries.reduce((sum, entry) => sum + entry.size, 0);
    if (admit !== undefined) {
      await bounded(steps, admit(newBytes));
    }
    if (quota !== undefined) {
      const bound: Bound = (work) => bounded(steps, work);
      evictions = await planEvictions({ stateRoot, sessionId, newBytes, quota, sandboxRunning, heldByLineage, bound });
    }
    const treeDir = join(checkpointDir, TREE_DIR);
    await makePrivateDir(treeDir);
    await bounded(steps, copyTree(pinned.realPath, treeDir, true));
    verifyPinnedAt(pinned, workspaceRoot);
    if (!hot) {
      await requireSandboxStopped(sandboxRunning, sessionId);
    }
    const after = await bounded(steps, scanTree(pinned.realPath, pinned));
    if (!sameEntries(before.entries, after.entries) || !sameStamps(before.stamps, after.stamps)) {
      throw makeRealmError("LOCK_CONFLICT");
    }
    manifest = { schema: MANIFEST_SCHEMA, entries: before.entries };
    // The tree is durable (copyTree synced it), so the manifest is published whole after it, and only then is the snapshot
    // complete: a lineage node written by the caller never describes a torn manifest.
    await bounded(steps, writeManifestDurably(checkpointDir, manifest));
    scanNotes = before.notes;
    if (pair !== undefined) {
      recordPair(stateRoot, sessionId, {
        substrateCheckpointId: pair.substrateCheckpointId,
        realmSnapshotId,
        order: "substrate-first",
        ...(pair.graphId === undefined ? {} : { graphId: pair.graphId }),
        ...(pair.tenancy === undefined ? {} : { tenancy: pair.tenancy }),
      });
    }
  } catch (error) {
    throw await undoSnapshot(error, checkpointDir, steps);
  }
  // The snapshot has committed, so the evictions the gate planned run now.
  const removeBounded = (path: string): Promise<void> => bounded(steps, removeDir(path));
  const evictionWarnings = await commitEvictions(stateRoot, sessionId, evictions, removeBounded);
  return { manifest, warnings: [...scanNotes.map(noteWarning), ...evictionWarnings] };
}

// A stop-free snapshot does not run the recovery of a crashed restore: that recovery moves entries in the workspace, so it
// needs a stopped sandbox. It refuses while a work directory is left, and the next stopped operation recovers it.
async function refuseUnrecoveredRestore(stateRoot: string, sessionId: string): Promise<void> {
  const names = await withTimeout(readdir(checkpointSessionDirOf(stateRoot, sessionId)), CHECKPOINT_OP_TIMEOUT_MS, "TOOL_TIMEOUT");
  if (names.some((name) => name.startsWith(WORK_DIR_PREFIX))) {
    throw makeRealmError("LOCK_CONFLICT");
  }
}

// A failed snapshot removes its partial checkpoint. A step still running keeps it, since the step may still write there.
async function undoSnapshot(error: unknown, checkpointDir: string, steps: Steps): Promise<RealmError> {
  const stuck = await quiesce(steps);
  if (stuck !== undefined) {
    return stuck;
  }
  const removal = await tryRemove(removeDir, checkpointDir);
  return removal === undefined ? asRealmError(error, "WRITE_NOT_ATOMIC") : withCleanupCause(error, removal);
}

async function restoreFromCheckpoint(request: RestoreRequest): Promise<CheckpointResult> {
  const { stateRoot } = request;
  const workspace = resolveWorkspace(request);
  const checkpointDir = checkpointDirOf(stateRoot, workspace.sessionId, request.checkpointId);
  await refuseStateInsideRoot(workspace.pinned, stateRoot);
  // A checkpoint is immutable once written, so it is read before the lock; a missing one is refused here.
  const stored = await readCheckpoint(checkpointDir);
  const lockPath = acquireSessionLock(checkpointSessionDirOf(stateRoot, workspace.sessionId));
  const steps: Steps = { pending: undefined, stuck: false };
  return settleUnderLock(lockPath, steps, () => restoreLocked(request, workspace, checkpointDir, stored, steps));
}

async function restoreLocked(
  request: RestoreRequest,
  workspace: Workspace,
  checkpointDir: string,
  stored: CheckpointManifest,
  steps: Steps,
): Promise<CheckpointResult> {
  const { stateRoot } = request;
  const { pinned, sessionId, workspaceRoot, sandboxRunning } = workspace;
  await requireSandboxStopped(sandboxRunning, sessionId);
  await recoverSession(stateRoot, sessionId, pinned, workspaceRoot, steps);

  // The work directory sits beside the checkpoints, outside the root. It holds the staged copy and the backup.
  const workDir = join(
    checkpointSessionDirOf(stateRoot, sessionId),
    `${WORK_DIR_PREFIX}${randomBytes(8).toString("hex")}`,
  );
  const stage = join(workDir, STAGE_DIR);
  const backup = join(workDir, BACKUP_DIR);
  const moved: MovedNames = { movedOut: [], movedIn: [] };
  try {
    await makePrivateDir(workDir);
    if ((await stat(workDir)).dev !== pinned.dev) {
      throw makeRealmError("POLICY_DENIED");
    }
    await makePrivateDir(stage);
    await makePrivateDir(backup);
    await bounded(steps, copyTree(join(checkpointDir, TREE_DIR), stage));
    verifyPinnedAt(pinned, workspaceRoot);
    await requireSandboxStopped(sandboxRunning, sessionId);
    const staged = await bounded(steps, scanTree(stage));
    if (!sameEntries(staged.entries, stored.entries)) {
      // A checkpoint whose content differs from its manifest is corrupt. Nothing has moved yet.
      throw makeRealmError("SCHEMA_INVALID");
    }
    await swapEntries(request, workspace, workDir, stored, steps, moved);
    await bounded(steps, writeDurableMarker(workDir, COMMITTED_FILE));
  } catch (error) {
    throw await undoRestore(error, pinned.realPath, workDir, moved, steps);
  }

  // The restored manifest matched and the commit marker is written, so the moved-aside originals are no longer needed.
  // The restore has committed, so a failed removal is a warning, not an error: the next operation removes the directory.
  const removal = await tryRemove(request.removeWorkDir ?? removeDir, workDir);
  return { manifest: stored, warnings: removal === undefined ? [] : [`${removal.code}: ${workDir}`] };
}

// Undoes a failed restore. Once every step has settled, the moved entries go back and the work directory is removed. A
// rollback that fails throws, and the work directory is then kept for recovery.
async function undoRestore(
  error: unknown,
  root: string,
  workDir: string,
  moved: MovedNames,
  steps: Steps,
): Promise<RealmError> {
  const stuck = await quiesce(steps);
  if (stuck !== undefined) {
    return stuck;
  }
  if (moved.movedOut.length > 0 || moved.movedIn.length > 0) {
    await rollback(root, workDir, moved, steps);
  }
  const removal = await tryRemove(removeDir, workDir);
  return removal === undefined ? asRealmError(error, "WRITE_NOT_ATOMIC") : withCleanupCause(error, removal);
}

// Runs body under the session lock, then releases the lock. A failed body has undone its own work when it throws. The lock
// is released only once no step is still running. A step still running keeps the lock, with the tree and the work
// directory, for recovery, and the operation fails with TOOL_TIMEOUT. A failed release after a commit is a warning. A failed
// release of a failed operation becomes the cause of its error, so it never masks that error.
async function settleUnderLock(
  lockPath: string,
  steps: Steps,
  body: () => Promise<CheckpointResult>,
): Promise<CheckpointResult> {
  let result: CheckpointResult;
  try {
    result = await body();
  } catch (error) {
    const stuck = await quiesce(steps);
    if (stuck !== undefined) {
      throw stuck;
    }
    const release = releaseSessionLock(lockPath);
    throw release.ok ? asRealmError(error, "WRITE_NOT_ATOMIC") : withCleanupCause(error, release.error);
  }
  const release = releaseSessionLock(lockPath);
  return release.ok
    ? result
    : { manifest: result.manifest, warnings: [...result.warnings, `${release.error.code}: ${lockPath}`] };
}

// Recovers the work directories that a crashed operation left in the session's directory. Runs under the lock. A
// work directory with the committed marker holds a finished restore, so only its leftovers are removed. Otherwise the
// original tree returns first, and then the work directory is removed.
async function recoverSession(
  stateRoot: string,
  sessionId: string,
  pinned: PinnedRoot,
  workspaceRoot: string,
  steps: Steps,
): Promise<void> {
  const sessionDir = checkpointSessionDirOf(stateRoot, sessionId);
  const workNames = (await readdir(sessionDir)).filter((name) => name.startsWith(WORK_DIR_PREFIX)).sort();
  if (workNames.length === 0) {
    return;
  }
  verifyPinnedAt(pinned, workspaceRoot);
  for (const name of workNames) {
    const workDir = join(sessionDir, name);
    const committed = await presentAt(join(workDir, COMMITTED_FILE));
    if (!committed) {
      await returnOriginalTree(workDir, pinned.realPath, steps);
    }
    await bounded(steps, rm(workDir, { recursive: true, force: true }));
  }
}

// A crash leaves the original entries in the backup, and some restored entries in the root. Without the backed-up marker,
// phase A was not finished and no restored entry is in the root, so a root entry is set aside only when its name is also
// a backed-up original. With the marker, phase A had finished, so every root entry is a staged entry, and all of them are
// set aside into the stage. Then every backed-up original moves back.
async function returnOriginalTree(workDir: string, root: string, steps: Steps): Promise<void> {
  const backup = join(workDir, BACKUP_DIR);
  const stage = join(workDir, STAGE_DIR);
  const backedUp = (await presentAt(backup)) ? await readdir(backup) : [];
  const allBackedUp = await presentAt(join(workDir, BACKED_UP_FILE));
  if (!allBackedUp && backedUp.length === 0) {
    return;
  }
  await mkdir(stage, { recursive: true, mode: PRIVATE_DIR_MODE });
  for (const name of await readdir(root)) {
    if (!isExcludedRootEntry(name) && (allBackedUp || backedUp.includes(name))) {
      await bounded(steps, rename(join(root, name), join(stage, name)));
    }
  }
  // The marker goes before any original moves back: once an original is in the root, the root holds more than staged
  // entries, and a marker left in place would make the next recovery set that original aside.
  await bounded(steps, removeBackedUpMarker(workDir));
  for (const name of backedUp) {
    await bounded(steps, rename(join(backup, name), join(root, name)));
  }
}

async function swapEntries(
  request: RestoreRequest,
  workspace: Workspace,
  workDir: string,
  stored: CheckpointManifest,
  steps: Steps,
  moved: MovedNames,
): Promise<void> {
  const { pinned, sessionId, sandboxRunning } = workspace;
  const stage = join(workDir, STAGE_DIR);
  const backup = join(workDir, BACKUP_DIR);
  for (const name of (await readdir(pinned.realPath)).sort()) {
    if (isExcludedRootEntry(name)) {
      // The clean-room staging directory is another operation's scratch space: it is not in any checkpoint, so a restore
      // neither moves it aside nor deletes it with the backup.
      continue;
    }
    // A name is logged before its move starts, so rollback can find a move that completed after its bound expired.
    moved.movedOut.push(name);
    await bounded(steps, moveEntry(request.beforeMove, name, join(pinned.realPath, name), join(backup, name)));
  }
  // Every root entry is in the backup now. The marker is durable before the first move into the root, so a crash after
  // this point leaves a marker that means the root holds only staged entries.
  await bounded(steps, writeDurableMarker(workDir, BACKED_UP_FILE));
  for (const name of (await readdir(stage)).sort()) {
    moved.movedIn.push(name);
    await bounded(steps, moveEntry(request.beforeMove, name, join(stage, name), join(pinned.realPath, name)));
  }
  await requireSandboxStopped(sandboxRunning, sessionId);
  const restored = await bounded(steps, scanTree(pinned.realPath, pinned));
  if (!sameEntries(restored.entries, stored.entries)) {
    throw makeRealmError("WRITE_NOT_ATOMIC");
  }
}

// One move of swapEntries, run as a bounded step. The seam runs inside the step, so a seam that never settles hits
// the step bound.
async function moveEntry(
  beforeMove: RestoreRequest["beforeMove"],
  name: string,
  from: string,
  to: string,
): Promise<void> {
  await beforeMove?.(name);
  await rename(from, to);
}

// Moves back every entry that was moved: the staged entries first, newest first, then the originals. The original tree
// returns when this succeeds. A failure keeps the work directory, which still holds the original entries, for recovery.
// A step past its bound keeps its TOOL_TIMEOUT code, so the caller keeps the lock and the work directory.
async function rollback(root: string, workDir: string, moved: MovedNames, steps: Steps): Promise<void> {
  const stage = join(workDir, STAGE_DIR);
  const backup = join(workDir, BACKUP_DIR);
  const stagedBack: [from: string, to: string][] = [...moved.movedIn]
    .reverse()
    .map((name): [string, string] => [join(root, name), join(stage, name)]);
  const originalsBack: [from: string, to: string][] = [...moved.movedOut]
    .reverse()
    .map((name): [string, string] => [join(backup, name), join(root, name)]);
  try {
    for (const [from, to] of stagedBack) {
      await moveIfPresent(from, to, steps);
    }
    // Once an original is back in the root, the root holds more than staged entries, so the marker must be gone first.
    await bounded(steps, removeBackedUpMarker(workDir));
    for (const [from, to] of originalsBack) {
      await moveIfPresent(from, to, steps);
    }
  } catch (error) {
    if (error instanceof RealmError && error.code === "TOOL_TIMEOUT") {
      throw error;
    }
    // The original tree is not back in full, so the work directory is kept for recovery.
    throw makeRealmError("CLEANUP_FAILED", "WRITE_NOT_ATOMIC");
  }
}

async function moveIfPresent(from: string, to: string, steps: Steps): Promise<void> {
  if (await presentAt(from)) {
    await bounded(steps, rename(from, to));
  }
}

// Whether a path exists. Only a missing path counts as absent; any other failure to look is refused as
// WRITE_NOT_ATOMIC, so a rollback never skips a move it could not check.
async function presentAt(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (errnoOf(error) === "ENOENT") {
      return false;
    }
    throw asRealmError(error, "WRITE_NOT_ATOMIC");
  }
}

// Writes a marker (backed-up, committed) and makes it durable: the file is synced, then its directory. For the backed-up
// marker, nothing moves into the root until this returns; the committed marker is the commit point of a restore.
async function writeDurableMarker(workDir: string, name: string): Promise<void> {
  const handle = await open(join(workDir, name), "wx", 0o600);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(workDir);
}

// Removes the backed-up marker and makes the removal durable. Recovery reads the marker as "every root entry came from
// the stage", so the marker is gone before any original moves back into the root.
async function removeBackedUpMarker(workDir: string): Promise<void> {
  const marker = join(workDir, BACKED_UP_FILE);
  if (!(await presentAt(marker))) {
    return;
  }
  await rm(marker);
  await syncDirectory(workDir);
}

// ---- Shared helpers --------------------------------------------------------------------------------------------------

// The state root must lie outside the workspace root. A checkpoint of a root that holds the state directory would copy
// the state directory, and any secrets or OpenShell files in it, into the checkpoint.
async function refuseStateInsideRoot(pinned: PinnedRoot, stateRoot: string): Promise<void> {
  if (isInsideRoot(pinned, await realpathOfNearest(stateRoot, false))) {
    throw makeRealmError("POLICY_DENIED");
  }
}

async function ensureSessionDir(stateRoot: string, sessionId: string): Promise<void> {
  const sessionDir = checkpointSessionDirOf(stateRoot, sessionId);
  await mkdir(sessionDir, { recursive: true, mode: PRIVATE_DIR_MODE });
  await chmod(checkpointsDirOf(stateRoot), PRIVATE_DIR_MODE);
  await chmod(sessionDir, PRIVATE_DIR_MODE);
}

// Creating the checkpoint directory without its parents is the reservation. It fails when the id is already taken.
async function reserveCheckpointDir(path: string): Promise<void> {
  try {
    await mkdir(path, { mode: PRIVATE_DIR_MODE });
  } catch (error) {
    throw makeRealmError(errnoOf(error) === "EEXIST" ? "SCHEMA_INVALID" : "WRITE_NOT_ATOMIC");
  }
  try {
    await chmod(path, PRIVATE_DIR_MODE);
  } catch (error) {
    const removal = await tryRemove(removeDir, path);
    throw removal === undefined ? asRealmError(error, "WRITE_NOT_ATOMIC") : withCleanupCause(error, removal);
  }
}

// A checkpoint directory without a manifest is the partial of a snapshot that stopped before its manifest, which is
// written last. A partial holds no reservation, so it is removed under the lock before the id is reserved. A directory
// whose manifest can be read is complete and is left for the reservation to refuse. A manifest that is present but
// unreadable refuses the snapshot, so nothing is removed.
async function removePartialCheckpoint(checkpointDir: string): Promise<void> {
  const info = await withTimeout(lstatIfPresent(checkpointDir), CHECKPOINT_OP_TIMEOUT_MS, "TOOL_TIMEOUT");
  if (info === undefined || !info.isDirectory()) {
    return;
  }
  const manifest = await withTimeout(
    readManifestText(join(checkpointDir, MANIFEST_FILE)),
    CHECKPOINT_OP_TIMEOUT_MS,
    "TOOL_TIMEOUT",
  );
  if (manifest !== undefined) {
    return;
  }
  const removal = await tryRemove(removeDir, checkpointDir);
  if (removal !== undefined) {
    throw removal;
  }
}

async function makePrivateDir(path: string): Promise<void> {
  await mkdir(path, { mode: PRIVATE_DIR_MODE });
  await chmod(path, PRIVATE_DIR_MODE);
}

// A predicate that fails leaves the sandbox state unknown. The daemon cannot answer, so it is refused with REALM_NOT_ACTIVE.
async function requireSandboxStopped(sandboxRunning: SandboxRunning, sessionId: string): Promise<void> {
  let running: boolean;
  try {
    running = await sandboxRunning(sessionId);
  } catch {
    throw makeRealmError("REALM_NOT_ACTIVE");
  }
  if (running) {
    throw makeRealmError("LOCK_CONFLICT");
  }
}

// Every copy, scan and move passes through here. The step is recorded so that cleanup can wait for it.
function bounded<T>(steps: Steps, work: Promise<T>): Promise<T> {
  steps.pending = work;
  return withTimeout(work, CHECKPOINT_OP_TIMEOUT_MS, "TOOL_TIMEOUT");
}

// Waits, under the bound, for the step most recently started to settle. Cleanup touches the tree, the work directory and
// the lock only after this returns undefined. A step still running at expiry makes the operation stuck: from then on the
// tree, the work directory and the lock stay in place for recovery, and TOOL_TIMEOUT is returned.
async function quiesce(steps: Steps): Promise<RealmError | undefined> {
  if (steps.stuck) {
    return makeRealmError("TOOL_TIMEOUT");
  }
  if (steps.pending === undefined) {
    return undefined;
  }
  try {
    // A step's outcome already reached its caller through bounded(), or the caller had already failed with its timeout, so
    // only the step's settling is awaited here.
    await withTimeout(steps.pending.then(() => undefined, () => undefined), CHECKPOINT_OP_TIMEOUT_MS, "TOOL_TIMEOUT");
    return undefined;
  } catch (error) {
    steps.stuck = true;
    return asRealmError(error, "TOOL_TIMEOUT");
  }
}

// Removes a directory. A failure is returned as CLEANUP_FAILED, never thrown, so the caller decides whether it is a warning
// after a commit or the cause of the error it already throws.
async function tryRemove(remove: (path: string) => Promise<void>, path: string): Promise<RealmError | undefined> {
  try {
    await remove(path);
    return undefined;
  } catch {
    return makeRealmError("CLEANUP_FAILED");
  }
}

function removeDir(path: string): Promise<void> {
  return rm(path, { recursive: true, force: true });
}

// The operation's own error, with a failed cleanup recorded as its cause. The primary code stays the operation's.
function withCleanupCause(error: unknown, cleanup: RealmError): RealmError {
  return makeRealmError(asRealmError(error, "WRITE_NOT_ATOMIC").code, cleanup.code);
}

function asRealmError(error: unknown, code: ErrorCode): RealmError {
  return error instanceof RealmError ? error : makeRealmError(code);
}

// Climbs past ENOENT, and past ENOTDIR and ELOOP for a link target, to the nearest existing ancestor.
async function realpathOfNearest(path: string, linkTarget: boolean): Promise<string> {
  const missing: string[] = [];
  let existing = path;
  for (;;) {
    try {
      return join(await realpath(existing), ...missing);
    } catch (error: unknown) {
      const code = errnoOf(error);
      const climbs = code === "ENOENT" || (linkTarget && (code === "ENOTDIR" || code === "ELOOP"));
      if (!climbs) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      const parent = dirname(existing);
      if (parent === existing) {
        return path;
      }
      missing.unshift(basename(existing));
      existing = parent;
    }
  }
}

// Walks a tree and returns its manifest, sorted by path, with the per-entry stamps. Nothing is refused for what it finds:
// a special file is left out of the manifest and a link whose target resolves outside the containment root is recorded as
// the link it is, each as a note on the scan (workspace-scan-rules.ts), and the clean-room staging directory at the root is
// left out. Links are never followed.
export async function scanTree(treePath: string, containment?: PinnedRoot): Promise<Scan> {
  const out: Scan = { entries: [], stamps: new Map(), notes: [] };
  out.stamps.set("", stampOf(await lstat(treePath, { bigint: true })));
  await scanDirectory(treePath, "", containment, out);
  out.entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

async function scanDirectory(dir: string, prefix: string, containment: PinnedRoot | undefined, out: Scan): Promise<void> {
  for (const name of (await readdir(dir)).sort()) {
    if (prefix === "" && isExcludedRootEntry(name)) {
      continue;
    }
    const path = join(dir, name);
    const relPath = prefix === "" ? name : `${prefix}/${name}`;
    const info = await lstat(path, { bigint: true });
    out.stamps.set(relPath, stampOf(info));
    const mode = Number(info.mode) & MODE_BITS;
    const size = Number(info.size);
    if (info.isDirectory()) {
      out.entries.push({ path: relPath, type: "directory", mode, size: 0 });
      await scanDirectory(path, relPath, containment, out);
    } else if (info.isFile()) {
      out.entries.push({ path: relPath, type: "file", mode, size, sha256: await hashFile(path) });
    } else if (info.isSymbolicLink()) {
      const target = await readlink(path);
      const resolved = await realpathOfNearest(resolve(dirname(path), target), true);
      if (containment !== undefined && !isInsideRoot(containment, resolved)) {
        out.notes.push({ path: relPath, code: "PATH_ESCAPE" });
      }
      out.entries.push({ path: relPath, type: "symlink", mode, size, linkTarget: target });
    } else {
      out.notes.push({ path: relPath, code: "POLICY_DENIED" });
    }
  }
}

function stampOf(info: BigIntStats): string {
  return `${String(info.dev)}:${String(info.ino)}:${String(info.size)}:${String(info.mtimeNs)}:${String(info.ctimeNs)}`;
}

// Opens a source file for hashing or copying. Only the parent directory is resolved, with realpath. The basename is joined
// to that real parent and is never resolved, so a link at the final component is not followed. O_NOFOLLOW refuses a link
// swapped in after the scan with ELOOP, which is PATH_ESCAPE; any other open failure is WRITE_NOT_ATOMIC. O_NONBLOCK keeps
// a FIFO swapped in after the scan from blocking the open, and the regular-file check then refuses it as POLICY_DENIED.
// verifyDescriptor checks the descriptor against the joined path. A failure after the open closes the descriptor first.
// The caller owns the returned descriptor.
async function openSourceFile(path: string): Promise<number> {
  let realPath: string;
  let fd: number;
  try {
    realPath = join(await realpath(dirname(path)), basename(path));
    fd = openSync(realPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error: unknown) {
    throw makeRealmError(errnoOf(error) === "ELOOP" ? "PATH_ESCAPE" : "WRITE_NOT_ATOMIC");
  }
  try {
    if (!fstatSync(fd).isFile()) {
      throw makeRealmError("POLICY_DENIED");
    }
    verifyDescriptor(fd, realPath);
  } catch (error: unknown) {
    throw closeAfterFailure(fd, asRealmError(error, "WRITE_NOT_ATOMIC"));
  }
  return fd;
}

// Closes the descriptor after a failed step and returns the error to throw. The first error stays the one thrown. A failed
// close makes it CLEANUP_FAILED, with the first error's code as its cause, as openVerified reports it.
function closeAfterFailure(fd: number, error: RealmError): RealmError {
  try {
    closeSync(fd);
  } catch {
    return makeRealmError(error.code, "CLEANUP_FAILED");
  }
  return error;
}

// Hashes a regular file through a descriptor from openSourceFile, so a FIFO swapped in after the scan is refused instead of
// blocking the open. The read stream owns the descriptor and closes it when the file ends or the read fails.
async function hashFile(path: string): Promise<string> {
  const fd = await openSourceFile(path);
  const hash = createHash("sha256");
  const stream: AsyncIterable<Buffer> = createReadStream(path, { fd });
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

// Copies a regular file through a descriptor from openSourceFile, as hashFile does. The read stream closes the descriptor
// on success and on failure, since pipeline destroys it when the copy fails. The destination is created exclusively, as
// COPYFILE_EXCL made it; the caller sets its mode afterwards. A durable copy syncs the file before it closes it.
async function copyRegularFile(from: string, to: string, durable: boolean): Promise<void> {
  const out = await open(to, "wx", COPY_FILE_MODE);
  try {
    const fd = await openSourceFile(from);
    await pipeline(createReadStream(from, { fd }), out.createWriteStream({ autoClose: false }));
    if (durable) {
      await out.sync();
    }
  } finally {
    await out.close();
  }
}

// Copies a tree entry by entry. Links are recreated with their target text, never followed. A directory is created
// private, filled, and then given its real mode, so a read-only directory never blocks its own contents. A special file
// is not copied and the clean-room staging directory at the root is left out, as scanTree leaves them out of the manifest.
// A durable copy syncs every file and directory it writes, so a checkpoint's tree is on disk before its manifest is.
export function copyTree(source: string, destination: string, durable = false): Promise<void> {
  return copyEntries(source, destination, durable, true);
}

async function copyEntries(source: string, destination: string, durable: boolean, atRoot: boolean): Promise<void> {
  for (const name of (await readdir(source)).sort()) {
    if (atRoot && isExcludedRootEntry(name)) {
      continue;
    }
    const from = join(source, name);
    const to = join(destination, name);
    const info = await lstat(from);
    if (info.isDirectory()) {
      await makePrivateDir(to);
      await copyEntries(from, to, durable, false);
      await chmod(to, info.mode & MODE_BITS);
    } else if (info.isFile()) {
      await copyRegularFile(from, to, durable);
      await chmod(to, info.mode & MODE_BITS);
    } else if (info.isSymbolicLink()) {
      await symlink(await readlink(from), to);
    }
  }
  if (durable) {
    await syncDirectory(destination);
  }
}

export function sameEntries(a: readonly ManifestEntry[], b: readonly ManifestEntry[]): boolean {
  return a.length === b.length && a.every((entry, index) => {
    const other = b[index];
    return (
      other !== undefined &&
      entry.path === other.path &&
      entry.type === other.type &&
      entry.mode === other.mode &&
      entry.size === other.size &&
      entry.linkTarget === other.linkTarget &&
      entry.sha256 === other.sha256
    );
  });
}

function sameStamps(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  return a.size === b.size && [...a].every(([path, stamp]) => b.get(path) === stamp);
}

// Reads the checkpoint's two entries before the lock, each under the operation bound. A missing entry is absent; any other
// failure is refused with a typed error, never dropped.
export async function readCheckpoint(checkpointDir: string): Promise<CheckpointManifest> {
  const text = await withTimeout(
    readManifestText(join(checkpointDir, MANIFEST_FILE)),
    CHECKPOINT_OP_TIMEOUT_MS,
    "TOOL_TIMEOUT",
  );
  const tree = await withTimeout(
    lstatIfPresent(join(checkpointDir, TREE_DIR)),
    CHECKPOINT_OP_TIMEOUT_MS,
    "TOOL_TIMEOUT",
  );
  if (text === undefined || tree === undefined || !tree.isDirectory()) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return parseManifest(text);
}

// Reads a manifest without blocking on a special file. The open is non-blocking and never follows a link, so a FIFO, a
// device or a socket returns at once and is refused by fstat before any read. A link is refused at the open. The descriptor
// is closed on every path. A missing manifest is undefined.
async function readManifestText(path: string): Promise<string | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error: unknown) {
    if (isAbsent(error)) {
      return undefined;
    }
    throw makeRealmError(isNonRegularOpenError(error) ? "POLICY_DENIED" : "SCHEMA_INVALID");
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw makeRealmError("POLICY_DENIED");
    }
    return await handle.readFile("utf8");
  } catch (error: unknown) {
    throw asRealmError(error, "SCHEMA_INVALID");
  } finally {
    await closeHandle(handle);
  }
}

// An open that fails on a path which is not a regular file: a link (ELOOP under O_NOFOLLOW), or a socket or a device with
// no driver (ENXIO). Both are refused with the non-regular-file code scanTree uses.
function isNonRegularOpenError(error: unknown): boolean {
  const code = errnoOf(error);
  return code === "ELOOP" || code === "ENXIO";
}

// A path that does not exist, or whose parent is not a directory, is absent rather than a failure.
function isAbsent(error: unknown): boolean {
  const code = errnoOf(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

async function lstatIfPresent(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error: unknown) {
    if (isAbsent(error)) {
      return undefined;
    }
    throw makeRealmError("SCHEMA_INVALID");
  }
}

async function closeHandle(handle: FileHandle): Promise<void> {
  try {
    await handle.close();
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

