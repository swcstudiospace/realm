// Reported directory list (D-36, FS-01, FS-03). Canonicalizes first and applies the
// credential check to the listed directory. Entries are reported with their kind; symlinks
// are reported with their link text and are never followed. Every directory is read through a
// pinned, verified descriptor, so a directory swapped after resolution is not read. A depth
// above 1 descends level by level (a credential directory is reported, not descended); nested
// entries are named by their "/" separated path below the listed directory. At most
// MAX_LIST_ENTRIES entries are returned, shallower levels first, sorted by name, and
// truncated is set when more exist or a subdirectory could not be read.

import { readdirSync, readlinkSync, closeSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { makeRealmError, RealmError } from "../core/errors.js";
import { pinDirectory } from "./atomic-write.js";
import { canonicalize, lstatIfPresent, PROC_FD_DIR } from "./canonicalize.js";
import { assertCredentialAccess, isCredentialAllowed, isCredentialDenied, relPathOf } from "./credentials.js";
import type { PinnedRoot } from "./root.js";

const MAX_LIST_ENTRIES = 1000;

export type EntryKind = "file" | "dir" | "symlink" | "other";

export interface ListEntry {
  readonly name: string;
  readonly kind: EntryKind;
  // Present only for symlinks: the link text, read without following the link.
  readonly target?: string;
}

export interface ListFound {
  readonly status: "found";
  readonly entries: readonly ListEntry[];
  readonly truncated: boolean;
}

export interface ListAbsent {
  readonly status: "absent";
}

export type ListResult = ListFound | ListAbsent;

export interface ListOptions {
  readonly credentialAllow: readonly string[];
  // Levels to report. 0 and 1 (the default) report the directory's own entries.
  readonly depth?: number;
}

interface PendingDir {
  readonly path: string;
  // The entry-name prefix of this directory's children, "" for the listed directory.
  readonly prefix: string;
  readonly level: number;
}

export function listDir(root: PinnedRoot, relPath: string, options: ListOptions): ListResult {
  const resolved = canonicalize(root, relPath, { mode: "read" });
  const base = relPathOf(root, resolved);
  assertCredentialAccess(base, options.credentialAllow);
  if (resolved.status === "absent") {
    return { status: "absent" };
  }
  const dir = resolved.realPath;
  const stats = lstatIfPresent(dir);
  if (stats === null || !stats.isDirectory()) {
    throw makeRealmError("PATH_ESCAPE");
  }
  const depth = options.depth ?? 1;
  const entries: ListEntry[] = [];
  const queue: PendingDir[] = [{ path: dir, prefix: "", level: 1 }];
  let truncated = false;
  // The queue grows while it is walked: breadth first, so a cap keeps the shallow entries.
  for (const pending of queue) {
    const room = MAX_LIST_ENTRIES - entries.length;
    let listed: { readonly entries: readonly ListEntry[]; readonly total: number };
    try {
      listed = readPinned(pending.path, pending.prefix, room);
    } catch (error: unknown) {
      if (pending.level === 1 || !(error instanceof RealmError)) {
        throw error;
      }
      // An unreadable subdirectory is not the caller's target: the listing is reported incomplete.
      truncated = true;
      continue;
    }
    for (const entry of listed.entries) {
      entries.push(entry);
      if (entry.kind !== "dir" || pending.level >= depth) {
        continue;
      }
      const rel = base === "" ? entry.name : `${base}/${entry.name}`;
      if (isCredentialDenied(rel) && !isCredentialAllowed(options.credentialAllow, rel)) {
        continue;
      }
      queue.push({ path: join(dir, entry.name), prefix: `${entry.name}/`, level: pending.level + 1 });
    }
    if (listed.total > room) {
      truncated = true;
      break;
    }
  }
  return { status: "found", entries: entries.sort(byName), truncated };
}

// The first `room` entries of one directory in name order, and how many it holds. The directory is
// read through its verified descriptor. A directory that cannot be read cannot be verified, so it
// fails closed with PATH_ESCAPE.
function readPinned(
  path: string,
  prefix: string,
  room: number,
): { readonly entries: readonly ListEntry[]; readonly total: number } {
  let fd: number | undefined;
  try {
    fd = pinDirectory(path, PROC_FD_DIR);
    const via = join(PROC_FD_DIR, String(fd));
    const dirents = readdirSync(via, { withFileTypes: true }).sort(byName);
    return {
      entries: dirents.slice(0, room).map((entry) => describeEntry(via, prefix, entry)),
      total: dirents.length,
    };
  } catch {
    // Every failure, pinDirectory's included (raw EACCES/EMFILE included), is the
    // classified PATH_ESCAPE the caller turns into a truncated deep listing.
    throw makeRealmError("PATH_ESCAPE");
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

function byName(a: { readonly name: string }, b: { readonly name: string }): number {
  if (a.name === b.name) {
    return 0;
  }
  return a.name < b.name ? -1 : 1;
}

function describeEntry(dir: string, prefix: string, entry: Dirent): ListEntry {
  const name = `${prefix}${entry.name}`;
  if (entry.isSymbolicLink()) {
    return { name, kind: "symlink", target: readlinkSync(join(dir, entry.name)) };
  }
  return { name, kind: kindOf(entry) };
}

function kindOf(entry: Dirent): EntryKind {
  if (entry.isFile()) {
    return "file";
  }
  if (entry.isDirectory()) {
    return "dir";
  }
  return "other";
}
