// Copies a committed checkpoint of one session into another session's checkpoint directory (Realm 20, E13). The checkpoint
// library restores only a checkpoint of the session being restored, so a loop-crew handoff first imports the previous holder's
// boundary snapshot as a checkpoint of the next member, then restores it through the library's own path. The import is a copy,
// never a link or a mount: the destination holds its own tree, written file by file, and the source is only read.
//
// The copy is verified against the source checkpoint's own manifest (the content identity of src/session/checkpoint.ts): every
// path, type, mode, size, link target and sha256 must match, so a checkpoint edited on disk after it was taken is refused. The
// manifest is written last, so a directory without one is the partial of an import that stopped, never a checkpoint. The
// destination session's checkpoint lock (src/session/checkpoint-lock.ts) is held for the whole import, so it cannot interleave
// with a snapshot or a restore of that session. A failed import removes what it wrote; a step that outlives its bound keeps the
// lock and the directory for the library's recovery and the failure says the cleanup did not finish.

import { chmod, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import { withTimeout } from "../core/timeout.js";
import { errnoOf } from "../fs/canonicalize.js";
import { copyTree, readCheckpoint, sameEntries, scanTree, TREE_DIR } from "./checkpoint.js";
import { acquireSessionLock, releaseSessionLock } from "./checkpoint-lock.js";
import { writeManifestBytesDurably } from "./checkpoint-manifest.js";
import { checkpointDirOf, checkpointSessionDirOf, checkpointsDirOf } from "./paths.js";
import { checkpointContentDigest } from "./lineage.js";

// Each copy and scan runs under the checkpoint library's own step bound (CHECKPOINT_OP_TIMEOUT_MS): a tree can be large.
const IMPORT_STEP_TIMEOUT_MS = 300_000;
const PRIVATE_DIR_MODE = 0o700;
const MANIFEST_FILE = "manifest.json";

export interface ImportRequest {
  readonly stateRoot: string;
  // The session that took the checkpoint and the checkpoint's id there.
  readonly fromSessionId: string;
  readonly checkpointId: string;
  // The session that receives the copy and the checkpoint id the copy takes there. It must not exist yet.
  readonly toSessionId: string;
  readonly importId: string;
}

function asRealmError(error: unknown, fallback: ErrorCode): RealmError {
  return error instanceof RealmError ? error : makeRealmError(fallback);
}

// Waits for a step that may still be running after its bound expired. True when it settled (its own failure is already the
// import's failure); false when it is still running, so nothing may touch the tree it writes.
async function settled(pending: Promise<unknown> | undefined): Promise<boolean> {
  if (pending === undefined) {
    return true;
  }
  try {
    await withTimeout(pending, IMPORT_STEP_TIMEOUT_MS, "TOOL_TIMEOUT");
  } catch (error: unknown) {
    return !(error instanceof RealmError && error.code === "TOOL_TIMEOUT");
  }
  return true;
}

// Removes the checkpoint directory of an import. A directory that is absent is fine; one that cannot be removed is
// CLEANUP_FAILED.
export async function removeImportedCheckpoint(stateRoot: string, sessionId: string, importId: string): Promise<void> {
  // An id outside the safe set never names a directory: that refusal is SCHEMA_INVALID, not a failed cleanup.
  const directory = checkpointDirOf(stateRoot, sessionId, importId);
  try {
    await withTimeout(rm(directory, { recursive: true, force: true }), IMPORT_STEP_TIMEOUT_MS, "TOOL_TIMEOUT");
  } catch {
    throw makeRealmError("CLEANUP_FAILED");
  }
}

// Copies the checkpoint into the destination session and returns its content digest (the sha256 of its manifest.json, the same
// digest the lineage records for the source). A source that is absent, partial or malformed is SCHEMA_INVALID, a copy that
// differs from its manifest is SCHEMA_INVALID, an import id that is taken is SCHEMA_INVALID, and a destination session whose
// checkpoint lock is held is LOCK_CONFLICT.
export async function importCheckpoint(request: ImportRequest): Promise<string> {
  const { stateRoot, fromSessionId, checkpointId, toSessionId, importId } = request;
  const sourceDir = checkpointDirOf(stateRoot, fromSessionId, checkpointId);
  const sessionDir = checkpointSessionDirOf(stateRoot, toSessionId);
  const importDir = checkpointDirOf(stateRoot, toSessionId, importId);
  // The step most recently started: a step that outlives its bound is still running when the failure is handled.
  const steps: { pending: Promise<unknown> | undefined } = { pending: undefined };
  const step = <T>(work: Promise<T>): Promise<T> => {
    steps.pending = work;
    return withTimeout(work, IMPORT_STEP_TIMEOUT_MS, "TOOL_TIMEOUT");
  };
  try {
    const manifest = await readCheckpoint(sourceDir);
    const manifestBytes = await step(readFile(join(sourceDir, MANIFEST_FILE)));
    await mkdir(sessionDir, { recursive: true, mode: PRIVATE_DIR_MODE });
    await chmod(checkpointsDirOf(stateRoot), PRIVATE_DIR_MODE);
    await chmod(sessionDir, PRIVATE_DIR_MODE);
    const lockPath = acquireSessionLock(sessionDir);
    let failure: unknown;
    let created = false;
    try {
      // Creating the directory without its parents is the reservation: an id that is taken is refused and never removed.
      try {
        await mkdir(importDir, { mode: PRIVATE_DIR_MODE });
      } catch (error: unknown) {
        throw makeRealmError(errnoOf(error) === "EEXIST" ? "SCHEMA_INVALID" : "WRITE_NOT_ATOMIC");
      }
      created = true;
      await chmod(importDir, PRIVATE_DIR_MODE);
      const treeDir = join(importDir, TREE_DIR);
      await mkdir(treeDir, { mode: PRIVATE_DIR_MODE });
      await chmod(treeDir, PRIVATE_DIR_MODE);
      await step(copyTree(join(sourceDir, TREE_DIR), treeDir, true));
      const copied = await step(scanTree(treeDir));
      if (!sameEntries(manifest.entries, copied.entries)) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      await step(writeManifestBytesDurably(importDir, manifestBytes));
    } catch (error: unknown) {
      failure = error;
    }
    const quiet = await settled(steps.pending);
    let cleanup: RealmError | undefined;
    if (failure !== undefined && created && quiet) {
      try {
        await removeImportedCheckpoint(stateRoot, toSessionId, importId);
      } catch (error: unknown) {
        cleanup = asRealmError(error, "CLEANUP_FAILED");
      }
    }
    // A step still running keeps the lock: the library's recovery takes it over once its owner is provably gone.
    const released = quiet ? releaseSessionLock(lockPath) : undefined;
    if (failure !== undefined) {
      const primary = asRealmError(failure, "WRITE_NOT_ATOMIC");
      throw cleanup !== undefined || !quiet ? makeRealmError(primary.code, "CLEANUP_FAILED") : primary;
    }
    if (released !== undefined && !released.ok) {
      await removeImportedCheckpoint(stateRoot, toSessionId, importId);
      throw released.error;
    }
    const digest = checkpointContentDigest(stateRoot, toSessionId, importId);
    if (digest === undefined) {
      throw makeRealmError("WRITE_NOT_ATOMIC");
    }
    return digest;
  } catch (error: unknown) {
    throw asRealmError(error, "WRITE_NOT_ATOMIC");
  }
}
