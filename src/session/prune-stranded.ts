import { closeSync, constants, fstatSync, linkSync, openSync, opendirSync, renameSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { assertDirectoryPinned, pinDirectory } from "../fs/atomic-write.js";
import { lstatIfPresent, PROC_FD_DIR } from "../fs/canonicalize.js";
import { sessionsDirOf } from "./paths.js";

// F-4: removes `.prune-*` traces stranded in the sessions directory
// itself past retention: unlinkIfIdentity renames the live source to
// `.prune-<uuid>` in that directory during quarantine, and a failed
// move-back strands it there, where neither the quarantine-dir scan
// nor listing ever looks. Pinned and identity-bound like the
// quarantine scan, under the caller's remaining entry/deadline bound;
// a fresh trace is retained. A lost pin race (absent, swapped or
// unpinnable directory) skips the sweep instead of failing the prune.
export function pruneStrandedSessionsTraces(
  stateDir: string,
  nowMs: number,
  maxAgeMs: number,
  budget: { readonly maxEntries?: number; readonly isPastDeadline?: () => boolean; readonly onTruncated?: () => void } | undefined,
  startedAt: number,
  examinedSoFar: number,
): { readonly removed: number; readonly examined: number; readonly truncated: boolean } {
  const sessionsDir = sessionsDirOf(stateDir);
  const stats = lstatIfPresent(sessionsDir);
  if (stats === null || !stats.isDirectory() || stats.isSymbolicLink()) {
    return { removed: 0, examined: examinedSoFar, truncated: false };
  }
  const maxEntries = budget?.maxEntries ?? 10_000;
  let fd: number | undefined;
  let pinned: boolean;
  try {
    fd = pinDirectory(sessionsDir, PROC_FD_DIR);
    const opened = fstatSync(fd);
    pinned = opened.dev === stats.dev && opened.ino === stats.ino;
    if (pinned) assertDirectoryPinned(fd, sessionsDir, PROC_FD_DIR);
  } catch {
    pinned = false;
  }
  if (!pinned || fd === undefined) {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* best-effort close */ } }
    return { removed: 0, examined: examinedSoFar, truncated: false };
  }
  let removed = 0;
  let examined = examinedSoFar;
  let truncated = false;
  try {
    const viaDir = join(PROC_FD_DIR, String(fd));
    const dirHandle = opendirSync(viaDir, { bufferSize: 1 });
    try {
      for (;;) {
        const entry = dirHandle.readSync();
        if (entry === null) break;
        // Per-entry deadline check before the .prune-* filter (as in pruneQuarantine): a directory flooded with non-.prune entries is deadline-bounded, not only maxEntries-bounded.
        { let callerPast = false; if (budget?.isPastDeadline !== undefined) { try { callerPast = budget.isPastDeadline(); } catch { callerPast = true; } } const pastDeadline = callerPast || (budget?.isPastDeadline === undefined && performance.now() - startedAt >= 2_000); if (pastDeadline) { truncated = true; break; } }
        if (examined >= maxEntries) { truncated = true; break; }
        examined += 1;
        if (!entry.isFile() || !entry.name.startsWith(".prune-")) continue;
        const via = join(viaDir, entry.name);
        const stale = lstatIfPresent(via);
        if (stale === null || !stale.isFile() || stale.isSymbolicLink()) continue;
        if (nowMs - stale.mtimeMs > maxAgeMs) {
          let pastNow = false;
          if (budget?.isPastDeadline !== undefined) { try { pastNow = budget.isPastDeadline(); } catch { pastNow = true; } }
          if (pastNow || (budget?.isPastDeadline === undefined && performance.now() - startedAt >= 2_000)) { truncated = true; break; }
          if (unlinkIfIdentity(via, stale.dev, stale.ino, stale.mtimeMs, stale.ctimeMs)) removed += 1;
        }
      }
    } finally { try { dirHandle.closeSync(); } catch { /* keep the removed count */ } }
  } catch {
    truncated = true;
  } finally { try { closeSync(fd); } catch { /* keep the removed count */ } }
  return { removed, examined, truncated };
}

// F-54/F-9/F-3: unlinks only the inode examined. Node exposes no unlinkat, so
// the checked entry is first renamed (through the pinned directory) to a
// fresh random name only this call knows, its identity re-proved at that
// name through a new O_NOFOLLOW descriptor, and only then unlinked. A writer
// who swaps a replacement over `via` between the first check and the rename
// merely moves the replacement to the random name, where the re-proof fails
// and nothing is unlinked; the examined inode keeps its place under `via`.
export function unlinkIfIdentity(via: string, dev: number, ino: number, mtimeMs?: number, ctimeMs?: number, allowStrandedDrop = true): boolean {
  let fd: number;
  try {
    fd = openSync(via, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return false;
  }
  let movedAway = false;
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== dev || opened.ino !== ino || (mtimeMs !== undefined && opened.mtimeMs !== mtimeMs) || (ctimeMs !== undefined && opened.ctimeMs !== ctimeMs)) {
      return false;
    }
    const named = lstatIfPresent(via);
    if (named === null || named.dev !== dev || named.ino !== ino || named.mtimeMs !== opened.mtimeMs || named.ctimeMs !== opened.ctimeMs) return false;
    const trash = join(dirname(via), `.prune-${randomUUID()}`);
    // On any post-rename failure, put the file back at its original name
    // (when that name is still free) rather than stranding it under the
    // random `.prune-*` name, which listing never sees and the retention
    // prune reaches only past retention (in either directory).
    const moveBack = (): boolean => {
      if (!movedAway) return true;
      try {
        // Exclusive link, never rename: POSIX rename would overwrite a
        // replacement record created at via since the check, destroying it
        // and resurrecting the examined inode. linkSync fails EEXIST instead.
        linkSync(trash, via);
        movedAway = false;
        try { unlinkSync(trash); } catch {
          // F-6: the restored inode's duplicate at trash must not strand
          // either (in the sessions directory no listing/prune sees a
          // .prune-* name): drop it by identity, once.
          let dropped = false;
          if (allowStrandedDrop) { try { dropped = unlinkIfIdentity(trash, dev, ino, mtimeMs, undefined, false); } catch { dropped = false; } }
          if (!dropped) { try { unlinkSync(trash); dropped = lstatIfPresent(trash) === null; } catch { dropped = false; } }
          if (!dropped) {
            // Both names hard-link the same inode (re-proved at via): renaming the duplicate onto the restored name collapses them to one name instead of stranding an invisible duplicate.
            try {
              const restored = lstatIfPresent(via);
              if (restored !== null && restored.dev === dev && restored.ino === ino) { renameSync(trash, via); dropped = lstatIfPresent(trash) === null; }
            } catch { dropped = false; }
          }
          // Not cleanly restored while the duplicate survives: report false instead of true.
          if (!dropped) return false;
        }
        return true;
      } catch {
        // F-8: link-back failed (a replacement occupies via). Preserve the
        // examined inode under a visible operator-recoverable name beside
        // via -- never only at the invisible random trash name, which no
        // listing shows and the retention prune would eventually DELETE
        // (the only surviving copy). The replacement at via is never
        // adopted silently as proven -- callers see false and fail.
        try {
          const preserved = `${via}.stranded-${randomUUID()}`;
          linkSync(trash, preserved);
          try { unlinkSync(trash); } catch { /* duplicate at trash is pruned by retention; preserved copy survives */ }
        } catch { /* nothing more can be done; callers see false */ }
        return false;
      }
    };
    renameSync(via, trash);
    movedAway = true;
    let movedFd: number;
    try {
      movedFd = openSync(trash, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      moveBack();
      return false;
    }
    try {
      const moved = fstatSync(movedFd);
      // No ctime comparison after the rename: renaming a file updates its
      // ctime, so the moved descriptor's ctime never equals the pre-rename
      // one. Device, inode and mtime are rename-invariant and carry the
      // identity proof here.
      if (!moved.isFile() || moved.dev !== dev || moved.ino !== ino || (mtimeMs !== undefined && moved.mtimeMs !== mtimeMs)) {
        moveBack();
        return false;
      }
    } catch {
      moveBack();
      return false;
    } finally {
      try { closeSync(movedFd); } catch { /* best-effort close */ }
    }
    try {
      unlinkSync(trash);
    } catch {
      moveBack();
      return false;
    }
    movedAway = false;
    return true;
  } catch {
    // Boolean contract: callers treat failure as "not unlinked" and decide
    // themselves; a stranded .prune-* trace is left for the retention prune.
    return false;
  } finally {
    try { closeSync(fd); } catch { /* best-effort close */ }
  }
}
