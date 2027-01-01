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
export function spellThroughAnchor(anchor: string, path: string, probe: AnchorProbe = ANCHOR_PROBE): string {
  if (!isAbsolute(path)) {
    return path;
  }
  try {
    const anchorPath = probe.realpath(anchor);
    const realPath = probe.realpath(path);
    const anchorStats = probe.stat(anchorPath);
    if (isInsideRoot(new PinnedRoot(anchorPath, anchorStats.dev, anchorStats.ino), realPath)) {
      return path;
    }
    const below: string[] = [];
    for (let current = realPath; ; current = dirname(current)) {
      if (isSameFile(probe.stat(current), anchorStats)) {
        const spelled = join(anchorPath, ...below);
        // A second mount below the alias would make the two spellings name different things: keep the caller's.
        return isSameFile(probe.stat(spelled), probe.stat(realPath)) ? spelled : path;
      }
      if (current === dirname(current)) {
        return path;
      }
      below.unshift(basename(current));
    }
  } catch {
    return path;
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

// The canonical real path of a root that may be a PinnedRoot or a raw path. A raw root must
// be absolute and resolve; anything else has no canonical root and admits nothing.
function canonicalRootPath(root: PinnedRoot | string): string | undefined {
  if (root instanceof PinnedRoot) {
    return root.realPath;
  }
  if (!isAbsolute(root)) {
    return undefined;
  }
  try {
    return realpathSync(root);
  } catch {
    return undefined;
  }
}

function tryRealpath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

// The canonical real path a candidate names. An existing path resolves through every symlink.
// A path that does not exist yet resolves its deepest existing ancestor through realpath and
// appends the remaining segment names, so a symlinked ancestor cannot hide an escape and a
// write target that is not created yet still gets a containment answer. A relative path, an
// unparsable path or an unresolved path with dot segments fails closed (undefined).
function canonicalCandidatePath(path: string): string | undefined {
  if (!isAbsolute(path)) {
    return undefined;
  }
  const direct = tryRealpath(path);
  if (direct !== undefined) {
    return direct;
  }
  if (path.split(sep).some((segment) => segment === "." || segment === "..")) {
    return undefined;
  }
  let current = path;
  const missing: string[] = [];
  for (;;) {
    const parent = dirname(current);
    if (parent === current) {
      return undefined;
    }
    const segment = basename(current);
    if (segment === "") {
      return undefined;
    }
    missing.unshift(segment);
    current = parent;
    const realParent = tryRealpath(current);
    if (realParent !== undefined) {
      return join(realParent, ...missing);
    }
  }
}

// True when the canonical real path of candidate equals a root or lies below at least one root.
// Every path is canonicalized with realpath first, so a symlink that points outside every root
// is refused even when its link path is spelled inside one. The check uses isInsideRoot, which
// compares path segments (a sibling such as "<root>2" is outside the root).
export function isInsideAnyRoot(roots: readonly (PinnedRoot | string)[], candidate: string): boolean {
  const canonicalCandidate = canonicalCandidatePath(candidate);
  if (canonicalCandidate === undefined) {
    return false;
  }
  return roots.some((root) => {
    const canonicalRoot = canonicalRootPath(root);
    return canonicalRoot !== undefined && isInsideRoot(new PinnedRoot(canonicalRoot, 0, 0), canonicalCandidate);
  });
}

// Refuses PATH_ESCAPE unless candidate lies inside at least one of the roots (FAB-03).
export function assertInsideAnyRoot(roots: readonly (PinnedRoot | string)[], candidate: string): void {
  if (!isInsideAnyRoot(roots, candidate)) {
    throw makeRealmError("PATH_ESCAPE");
  }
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
