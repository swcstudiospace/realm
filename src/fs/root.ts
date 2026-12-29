// Workspace root binding (D-22, D-29 step 1, F-9). This module owns only the bind
// step: it resolves a root with realpath, requires a directory, and returns the
// pinned root object that every other fs function takes. The walk lives in
// canonicalize.ts.

import { closeSync, constants, fstatSync, openSync, readlinkSync, realpathSync, statSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { makeRealmError } from "../core/errors.js";

// The directory that names an open descriptor's path on Linux. Without it, assertPinnedAt fails closed.
const PROC_FD_DIR = "/proc/self/fd";

export class PinnedRoot {
  readonly realPath: string;
  // The device and inode of the directory at bind time. verifyPinnedAt compares them to detect a
  // directory replaced after it was pinned.
  readonly dev: number;
  readonly ino: number;

  constructor(realPath: string, dev: number, ino: number) {
    this.realPath = realPath;
    this.dev = dev;
    this.ino = ino;
  }
}

// Binds a root. A root that cannot be resolved, is not a directory, or is not an
// absolute path fails with POLICY_DENIED (D-22).
export function bindRoot(path: string): PinnedRoot {
  if (!isAbsolute(path)) {
    throw makeRealmError("POLICY_DENIED");
  }
  const realPath = realpathOrDeny(path);
  const stats = statOrDeny(realPath);
  if (!stats.isDirectory()) {
    throw makeRealmError("POLICY_DENIED");
  }
  return new PinnedRoot(realPath, stats.dev, stats.ino);
}

// Binds a requested workspace under the policy (D-22). The requested path must be absolute
// and canonicalize. Every policy root must canonicalize too, even when an earlier one already
// contains the request. The canonical request must then lie inside at least one canonical
// policy root. Anything else fails with POLICY_DENIED.
export function bindWorkspaceUnderPolicy(
  policyRoots: readonly string[],
  requested: string,
): PinnedRoot {
  const root = bindRoot(requested);
  const roots = policyRoots.map((entry) => bindRoot(entry));
  if (roots.some((policyRoot) => isInsideRoot(policyRoot, root.realPath))) {
    return root;
  }
  throw makeRealmError("POLICY_DENIED", "PATH_ESCAPE");
}

// The two filesystem reads spellThroughAnchor makes, so a test can describe a bind mount without the privilege to make one.
export interface AnchorProbe {
  readonly realpath: (path: string) => string;
  readonly stat: (path: string) => { readonly dev: number; readonly ino: number };
}

const ANCHOR_PROBE: AnchorProbe = { realpath: (path) => realpathSync(path), stat: (path) => statSync(path) };

// A bind mount shows one directory under two real paths, and realpath cannot tell them apart. When the absolute `path`
// lies under a directory that is `anchor` itself (same device and inode) spelled another way, answers it spelled through
// the anchor's real path, so one tree keeps one session id and passes the workspace ceiling. Every other path, one that
// does not resolve included, comes back unchanged for the ordinary checks to judge. This only renames: it admits no
// directory that is not already inside the anchor.
function isMissingProbeError(error: unknown): boolean {
  const code = (error as { readonly code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export function spellThroughAnchor(anchor: string, path: string, probe: AnchorProbe = ANCHOR_PROBE): string {
  if (!isAbsolute(path)) {
    return path;
  }
  // A path that does not resolve (ENOENT/ENOTDIR on either realpath) is left for the ordinary
  // checks to judge. Any other probe failure (EACCES/EPERM on the anchor or an ancestor, say)
  // must not silently return the caller's spelling: once a real path exists, failing to stat
  // it or the anchor means the alias test could not run, so fail closed with POLICY_DENIED.
  let anchorPath: string;
  let realPath: string;
  let anchorStats: { readonly dev: number; readonly ino: number };
  try {
    anchorPath = probe.realpath(anchor);
    realPath = probe.realpath(path);
    anchorStats = probe.stat(anchorPath);
  } catch (error: unknown) {
    if (isMissingProbeError(error)) {
      return path;
    }
    throw makeRealmError("POLICY_DENIED");
  }
  if (path === realPath && isInsideRoot(new PinnedRoot(anchorPath, anchorStats.dev, anchorStats.ino), realPath)) {
    return path;
  }
  const statOrDeny = (target: string): { readonly dev: number; readonly ino: number } => {
    try {
      return probe.stat(target);
    } catch (error: unknown) {
      if (isMissingProbeError(error)) {
        throw makeRealmError("POLICY_DENIED");
      }
      throw makeRealmError("POLICY_DENIED");
    }
  };
  // Walk ancestors of realPath, '/' included (an alias of '/' itself only matches there), until
  // the anchor inode or a mount boundary above realPath's own mount: a match above a submount
  // would spell to a different directory anyway, so stopping at the boundary keeps the walk
  // bounded by the mount containing the path instead of every ancestor to '/'.
  const below: string[] = [];
  let childDev: number | undefined;
  for (let current = realPath; ; current = dirname(current)) {
    const stats = statOrDeny(current);
    if (isSameFile(stats, anchorStats)) {
      const spelled = join(anchorPath, ...below);
      // A second mount below the alias would make the two spellings name different things: keep the caller's.
      return isSameFile(statOrDeny(spelled), statOrDeny(realPath)) ? spelled : path;
    }
    if (current === dirname(current) || (childDev !== undefined && stats.dev !== childDev)) {
      return path;
    }
    childDev = stats.dev;
    below.unshift(basename(current));
  }
}

function isSameFile(left: { readonly dev: number; readonly ino: number }, right: { readonly dev: number; readonly ino: number }): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

// Returns the pinned root when requested names the same directory now, and throws POLICY_DENIED
// otherwise. The path is opened once, and the descriptor answers both questions: its device and
// inode must be the pinned ones, and the path /proc names for that descriptor must be the pinned
// real path. A directory swapped in at the path fails the first test. A pinned directory that
// moved and is reached through a link fails the second, because the real path no longer names it.
// Without /proc the second test cannot run, so the check fails closed.
export function verifyPinnedAt(pinned: PinnedRoot, requested: string): PinnedRoot {
  if (!isAbsolute(requested)) {
    throw makeRealmError("POLICY_DENIED");
  }
  const fd = openDirectoryOrDeny(requested);
  try {
    const stats = fstatSync(fd);
    if (stats.dev !== pinned.dev || stats.ino !== pinned.ino) {
      throw makeRealmError("POLICY_DENIED");
    }
    if (readlinkOrDeny(`${PROC_FD_DIR}/${String(fd)}`) !== pinned.realPath) {
      throw makeRealmError("POLICY_DENIED");
    }
  } finally {
    closeSync(fd);
  }
  return pinned;
}

// True when the absolute real path equals the root or lies below it. The check is
// on path segments, so a sibling such as "<root>2" is outside the root.
export function isInsideRoot(root: PinnedRoot, candidate: string): boolean {
  const rel = relative(root.realPath, candidate);
  if (rel === "") {
    return true;
  }
  if (isAbsolute(rel)) {
    return false;
  }
  return rel.split(sep)[0] !== "..";
}

function realpathOrDeny(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    throw makeRealmError("POLICY_DENIED");
  }
}

function statOrDeny(path: string): Stats {
  try {
    return statSync(path);
  } catch {
    throw makeRealmError("POLICY_DENIED");
  }
}

function openDirectoryOrDeny(path: string): number {
  try {
    return openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  } catch {
    throw makeRealmError("POLICY_DENIED");
  }
}

function readlinkOrDeny(path: string): string {
  try {
    return readlinkSync(path);
  } catch {
    throw makeRealmError("POLICY_DENIED");
  }
}
