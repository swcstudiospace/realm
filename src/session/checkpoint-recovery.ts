// Recovery of an interrupted restore (checkpoint.ts). A restore works in a `.restore-<hex>` directory of the session's
// checkpoint directory. Recovery returns the original entries to the workspace root and never deletes an entry it finds
// there: a root entry that is in the way is moved into `.set-aside-<hex>/entries` of the session's checkpoint directory,
// where it stays until the operator removes it. Those entries may hold work written after the interruption.
//
// The caller holds the session lock (checkpoint-lock.ts). Every step is a synchronous rename, so two callers in one process
// never interleave, and each step is safe to repeat after another interruption.

import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeRealmError, RealmError } from "../core/errors.js";
import { syncDirectory } from "../fs/atomic-write.js";
import { errnoOf } from "../fs/canonicalize.js";
import { type PinnedRoot, verifyPinnedAt } from "../fs/root.js";
import { isExcludedRootEntry } from "./workspace-scan-rules.js";

export const WORK_DIR_PREFIX = ".restore-";
export const STAGE_DIR = "stage";
export const BACKUP_DIR = "backup";
export const COMMITTED_FILE = "committed";
export const BACKED_UP_FILE = "backed-up";
const SET_ASIDE_PREFIX = ".set-aside-";
// The displaced entries sit one level down, so no workspace file name (manifest.json above all) can make the set-aside
// directory read as a checkpoint.
const SET_ASIDE_ENTRIES = "entries";

export interface RestoreRecovery {
  // Every work directory found. None holds an original entry any more, so the caller may remove them.
  readonly workDirs: readonly string[];
  // The ones whose restore had not committed and had moved entries: the workspace was changed to undo them.
  readonly undone: readonly string[];
  // Where the entries displaced by an undo now are.
  readonly setAside: readonly string[];
}

export function recoverInterruptedRestores(sessionDir: string, pinned: PinnedRoot): RestoreRecovery {
  try {
    const workDirs = readdirSync(sessionDir)
      .filter((name) => name.startsWith(WORK_DIR_PREFIX))
      .sort()
      .map((name) => join(sessionDir, name));
    const undone: string[] = [];
    const setAside: string[] = [];
    if (workDirs.length > 0) {
      verifyPinnedAt(pinned, pinned.realPath);
    }
    for (const workDir of workDirs) {
      if (present(join(workDir, COMMITTED_FILE))) {
        continue;
      }
      const backup = join(workDir, BACKUP_DIR);
      const originals = present(backup) ? readdirSync(backup) : [];
      // With the backed-up marker every root entry came from the stage. Without it, only a root entry that shares its name
      // with a moved-aside original is in the way.
      const marked = present(join(workDir, BACKED_UP_FILE));
      if (!marked && originals.length === 0) {
        continue;
      }
      const inTheWay = readdirSync(pinned.realPath).filter(
        (name) => !isExcludedRootEntry(name) && (marked || originals.includes(name)),
      );
      if (inTheWay.length > 0) {
        setAside.push(moveAside(sessionDir, pinned.realPath, inTheWay));
      }
      // The marker goes before any original moves back: left in place, it would make a later recovery set that original aside.
      if (marked) {
        rmSync(join(workDir, BACKED_UP_FILE));
        syncDirectory(workDir);
      }
      for (const name of originals) {
        renameSync(join(backup, name), join(pinned.realPath, name));
      }
      syncDirectory(pinned.realPath);
      if (originals.length > 0) {
        syncDirectory(backup);
      }
      undone.push(workDir);
    }
    return { workDirs, undone, setAside };
  } catch (error: unknown) {
    throw error instanceof RealmError ? error : makeRealmError("WRITE_NOT_ATOMIC");
  }
}

function moveAside(sessionDir: string, root: string, names: readonly string[]): string {
  const holder = join(sessionDir, `${SET_ASIDE_PREFIX}${randomBytes(8).toString("hex")}`);
  const entries = join(holder, SET_ASIDE_ENTRIES);
  mkdirSync(entries, { recursive: true, mode: 0o700 });
  // Said here, before the first move: the operation that called for the undo may still fail, and no later one reports it.
  process.stderr.write(`realm: undoing an interrupted restore of ${root}; displaced entries are kept: ${entries}\n`);
  for (const name of names) {
    renameSync(join(root, name), join(entries, name));
  }
  syncDirectory(entries);
  syncDirectory(holder);
  syncDirectory(sessionDir);
  syncDirectory(root);
  return entries;
}

// Only a missing path counts as absent; any other failure to look is thrown, so recovery never skips a move it could not check.
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error: unknown) {
    if (errnoOf(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
}
