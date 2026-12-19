// The staged copy a clean room mounts (Realm 20, E14). A clean room never touches the bound workspace: the source is a
// checkpoint (copied from the daemon's checkpoint store and verified against its manifest) or a git ref of the workspace
// (`git archive`, which reads objects and writes nothing), extracted into a fresh private directory. The directory lives under
// `<workspace root>/.realm-clean-rooms/<room id>`, because the compute driver mounts only directories inside the configured
// workspace root; a bound workspace that contains that directory (the workspace is the root itself) is refused, since the copy
// would then be written into it, and so is the staging while ANY live session's workspace contains it: that session mounts the
// staging area and its builder could read another project's copy or change a copy before its sandbox starts (FF-K-7). A session
// that binds the root after a copy was staged is not seen by this check; the copy lives only for the room's own bound. The copy
// is removed after the room is gone.

import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { makeRealmError } from "../core/errors.js";
import { errnoOf } from "../fs/canonicalize.js";
import { bindRoot, isInsideRoot, type PinnedRoot } from "../fs/root.js";
import { exportCheckpointTree } from "./checkpoint-export.js";
import { sessionIdOfWorkspace } from "./paths.js";
import { extractTar } from "./tar-extract.js";

// The directory under the configured workspace root that holds every staged copy.
export const CLEAN_ROOM_STAGE_DIR = ".realm-clean-rooms";
const STAGE_MODE = 0o700;

// A checkpoint id, or a git ref. The ref shape keeps an option out of git's argv: no leading dash, no range, no revision
// suffix, no path, bounded.
const CHECKPOINT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const GIT_REF = /^[A-Za-z0-9][A-Za-z0-9._/@^~-]{0,199}$/;

export type CleanRoomSource =
  | { readonly kind: "checkpoint"; readonly id: string }
  | { readonly kind: "ref"; readonly ref: string };

export function isCleanRoomSource(value: unknown): value is CleanRoomSource {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort().join(",");
  if (keys === "id,kind") {
    return record["kind"] === "checkpoint" && typeof record["id"] === "string" && CHECKPOINT_ID.test(record["id"]);
  }
  if (keys === "kind,ref") {
    const ref = record["ref"];
    return record["kind"] === "ref" && typeof ref === "string" && GIT_REF.test(ref) && !ref.includes("..");
  }
  return false;
}

// Runs `git archive --format=tar <revision>` in the workspace and returns the archive. The revision is the commit id the
// resolver returned, never the mutable ref. Production is runHostGitArchive (src/daemon/git-broker-host.ts); a test passes a fake.
export type GitArchiveRunner = (revision: string, workspaceDir: string) => Promise<Buffer>;

// Resolves a ref of the workspace to the commit id it names now (`git rev-parse --verify <ref>^{commit}`). Production is
// runHostGitResolve; a test passes a fake.
export type GitResolveRunner = (ref: string, workspaceDir: string) => Promise<string>;

// A copy on disk: its real path, the digest of the source it was built from and, for a git ref, the commit it resolved to.
export interface StagedCleanRoom {
  readonly dir: string;
  readonly digest: string;
  readonly commit?: string;
}

const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface StageDeps {
  readonly stateDir: string;
  // The configured workspace root (real path): the staging directory lives under it.
  readonly workspaceRoot: string;
  // The bound workspace the room is requested for, and its session id (the owner of checkpoints).
  readonly workspace: PinnedRoot;
  readonly workspaceSessionId: string;
  readonly archive: GitArchiveRunner;
  readonly resolve: GitResolveRunner;
  // The workspaces of the sessions that are live now (rooms included): none may contain the staging area.
  readonly liveWorkspaces: () => readonly PinnedRoot[];
}

// Makes every directory of a tree owner-accessible, then removes it. A checkpoint can hold a read-only directory, and a
// directory without write permission cannot have its entries unlinked.
export async function removeStagedTree(dir: string): Promise<void> {
  try {
    await makeRemovable(dir);
    await rm(dir, { recursive: true, force: true });
  } catch (error: unknown) {
    if (errnoOf(error) === "ENOENT") {
      return;
    }
    throw makeRealmError("CLEANUP_FAILED");
  }
}

async function makeRemovable(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isDirectory()) {
    return;
  }
  await chmod(path, STAGE_MODE);
  for (const name of await readdir(path)) {
    await makeRemovable(join(path, name));
  }
}

// Builds the copy of `source` for one room. On any failure the partial copy is removed before the error is rethrown, so a
// rejected stage leaves nothing behind (and the caller disposes only a stage that resolved).
export async function stageCleanRoom(deps: StageDeps, roomId: string, source: CleanRoomSource): Promise<StagedCleanRoom> {
  const root = join(deps.workspaceRoot, CLEAN_ROOM_STAGE_DIR);
  const dir = join(root, roomId);
  if ([deps.workspace, ...deps.liveWorkspaces()].some((workspace) => isInsideRoot(workspace, root))) {
    // A workspace contains the staging area: building the copy would write into it, or a live session would mount it.
    throw makeRealmError("POLICY_DENIED", "PATH_ESCAPE");
  }
  await mkdir(root, { recursive: true, mode: STAGE_MODE });
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory()) {
    throw makeRealmError("POLICY_DENIED");
  }
  try {
    await mkdir(dir, { mode: STAGE_MODE });
  } catch (error: unknown) {
    throw makeRealmError(errnoOf(error) === "EEXIST" ? "SANDBOX_NAME_IN_USE" : "POLICY_DENIED");
  }
  try {
    return await fill(deps, dir, source);
  } catch (error: unknown) {
    await removeStagedTree(dir);
    throw error;
  }
}

async function fill(deps: StageDeps, dir: string, source: CleanRoomSource): Promise<StagedCleanRoom> {
  if (source.kind === "checkpoint") {
    return { dir, digest: await exportCheckpointTree(deps.stateDir, deps.workspaceSessionId, source.id, dir) };
  }
  // The ref is resolved once and the archive is of that commit: the ref moving between the two cannot change what is staged,
  // and the receipt names the commit that was.
  const commit = await deps.resolve(source.ref, deps.workspace.realPath);
  if (!COMMIT_ID.test(commit)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const archive = await deps.archive(commit, deps.workspace.realPath);
  await extractTar(archive, dir);
  return { dir, digest: createHash("sha256").update(archive).digest("hex"), commit };
}

// The startup sweep of the staging area (FF-K-6). A daemon that crashed mid-room, or a stage that finished after its bound,
// leaves `<workspace root>/.realm-clean-rooms/<room id>` behind. Every directory there whose sandbox session id (derived from
// its path, as the room derives it) is not in `keepSessionIds` is removed; a directory of a session the reap adopted or kept
// is left to that session. A directory that cannot be removed is counted, never skipped silently. An absent staging area is
// nothing to sweep.
export async function sweepCleanRoomStages(
  workspaceRoot: string,
  keepSessionIds: ReadonlySet<string>,
): Promise<{ readonly removed: number; readonly failed: number }> {
  const root = join(bindRoot(workspaceRoot).realPath, CLEAN_ROOM_STAGE_DIR);
  let names: string[];
  try {
    const info = await lstat(root);
    if (!info.isDirectory()) {
      return { removed: 0, failed: 1 };
    }
    names = await readdir(root);
  } catch (error: unknown) {
    return errnoOf(error) === "ENOENT" ? { removed: 0, failed: 0 } : { removed: 0, failed: 1 };
  }
  let removed = 0;
  let failed = 0;
  for (const name of names) {
    const dir = join(root, name);
    if (keepSessionIds.has(sessionIdOfWorkspace(dir))) {
      continue;
    }
    try {
      await removeStagedTree(dir);
      removed += 1;
    } catch {
      // removeStagedTree reports only CLEANUP_FAILED; the count carries it to the startup report.
      failed += 1;
    }
  }
  return { removed, failed };
}
