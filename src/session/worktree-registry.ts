// Worktree registry (SPE-40639). Each registered worktree has one entry at
// <stateDir>/worktrees/<worktreeId>.json, holding
// { schema, worktreeId, graphId, runtimeId, sessionId, worktreeRoot, sandboxName, dev, ino }.
// The directory is mode 0700, each file mode 0600, and every write is atomic (atomicWriteFile).
// The worktree id is sessionIdOfWorkspace of the canonical root, so every alias of one
// directory names the same worktree and aliases coalesce. Registering an id that already
// holds an identical entry is idempotent; registering the same id with a different entry
// is SCHEMA_INVALID. graphId and runtimeId are opaque non-empty strings.

import { closeSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, posix } from "node:path";
import { makeRealmError, RealmError } from "../core/errors.js";
import {
  atomicWriteFile,
  observeSha256,
  syncDirectory,
  WriteNotAtomicError,
} from "../fs/atomic-write.js";
import { openCanonical } from "../fs/canonicalize.js";
import { bindRoot, PinnedRoot, verifyPinnedAt } from "../fs/root.js";
import {
  isSessionId,
  recordFileName,
  sandboxNameOfSession,
  sessionIdOfWorkspace,
} from "./paths.js";

const DIRECTORY_MODE = 0o700;
const ENTRY_SUFFIX = ".json";
const ENTRY_SCHEMA = 1;
const ENTRY_FIELDS = "dev,graphId,ino,runtimeId,sandboxName,schema,sessionId,worktreeId,worktreeRoot";

export interface WorktreeEntry {
  readonly schema: 1;
  readonly worktreeId: string;
  readonly graphId: string;
  readonly runtimeId: string;
  readonly sessionId: string;
  readonly worktreeRoot: string;
  readonly sandboxName: string;
  readonly dev: number;
  readonly ino: number;
}

export function worktreeRegistryDirOf(stateDir: string): string {
  return join(stateDir, "worktrees");
}

// The entry for a bound worktree, built in memory and written nowhere. The ids must be the
// ones derived from the pinned realpath; any other derivation is SCHEMA_INVALID.
// registerWorktreeEntry stores exactly this value, so the two cannot drift.
export function worktreeEntryOf(pinned: PinnedRoot, graphId: string, runtimeId: string): WorktreeEntry {
  assertOpaqueId(graphId);
  assertOpaqueId(runtimeId);
  const worktreeId = sessionIdOfWorkspace(pinned.realPath);
  return {
    schema: ENTRY_SCHEMA,
    worktreeId,
    graphId,
    runtimeId,
    sessionId: worktreeId,
    worktreeRoot: pinned.realPath,
    sandboxName: sandboxNameOfSession(worktreeId),
    dev: pinned.dev,
    ino: pinned.ino,
  };
}

// Registers the worktree at worktreeRoot for a graph and runtime. The path must be absolute
// and already normalized (no traversal, no trailing separator); it is resolved to its
// canonical root, so aliases of one directory register the same id. Registering an id that
// already holds an identical entry returns that entry; registering the same id with a
// different entry is SCHEMA_INVALID and the stored entry is left untouched.
export function registerWorktreeEntry(
  stateDir: string,
  worktreeRoot: string,
  graphId: string,
  runtimeId: string,
): WorktreeEntry {
  assertNormalizedAbsolutePath(worktreeRoot);
  const pinned = bindRoot(worktreeRoot);
  const entry = worktreeEntryOf(pinned, graphId, runtimeId);
  const fileName = recordFileName(entry.worktreeId);
  const dir = worktreeRegistryDirOf(stateDir);
  mkdirSync(dir, { recursive: true, mode: DIRECTORY_MODE });
  assertPrivateDirectory(dir);
  const existing = readWorktreeEntry(stateDir, entry.worktreeId);
  if (existing !== null) {
    if (!isIdenticalEntry(existing, entry)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return existing;
  }
  const root = bindRoot(dir);
  const target = join(root.realPath, fileName);
  const text = `${JSON.stringify(entry, null, 2)}\n`;
  atomicWriteFile(target, text, { expectedPriorSha256: observeSha256(target) });
  return entry;
}

// The stored entry for a worktree id, or null when there is none. A file that names another
// id, another directory, another session id or sandbox name, or whose schema is not 1, is
// SCHEMA_INVALID.
export function readWorktreeEntry(stateDir: string, worktreeId: string): WorktreeEntry | null {
  const fileName = recordFileName(worktreeId);
  const dir = worktreeRegistryDirOf(stateDir);
  if (!existsSync(dir)) {
    return null;
  }
  const opened = openCanonical(bindRoot(dir), fileName);
  if (opened.status === "absent") {
    return null;
  }
  let text: string;
  try {
    text = readFileSync(opened.fd, "utf8");
  } finally {
    closeSync(opened.fd);
  }
  return parseEntry(text, worktreeId);
}

// Removes the entry for a worktree id. Removing an entry that does not exist is a no-op.
export function removeWorktreeEntry(stateDir: string, worktreeId: string): void {
  const fileName = recordFileName(worktreeId);
  const dir = worktreeRegistryDirOf(stateDir);
  if (!existsSync(dir)) {
    return;
  }
  const realPath = bindRoot(dir).realPath;
  rmSync(join(realPath, fileName), { force: true });
  try {
    syncDirectory(realPath);
  } catch (error: unknown) {
    if (error instanceof RealmError) {
      throw error;
    }
    throw new WriteNotAtomicError(true);
  }
}

// The worktree ids of the entry files, sorted. A name is taken only when it is a regular
// file ending in .json whose stem passes isSessionId. No file is opened or parsed. An absent
// directory lists nothing.
export function listWorktreeEntryIds(stateDir: string): readonly string[] {
  const dir = worktreeRegistryDirOf(stateDir);
  if (!existsSync(dir)) {
    return [];
  }
  const ids: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(ENTRY_SUFFIX)) {
      continue;
    }
    const worktreeId = entry.name.slice(0, -ENTRY_SUFFIX.length);
    if (isSessionId(worktreeId)) {
      ids.push(worktreeId);
    }
  }
  return ids.sort();
}

// Checks that the entry's directory is still the directory it was registered as. A moved
// directory, a directory replaced at the same path, and a link at the path are POLICY_DENIED
// (verifyPinnedAt).
export function verifyWorktreeEntry(entry: WorktreeEntry): PinnedRoot {
  const pinned = new PinnedRoot(entry.worktreeRoot, entry.dev, entry.ino);
  return verifyPinnedAt(pinned, entry.worktreeRoot);
}

// The registry directory must be a real directory, not a link, at mode 0700. Anything else
// is refused before a file is written or read under it.
function assertPrivateDirectory(dir: string): void {
  const stats = lstatSync(dir);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw makeRealmError("PATH_ESCAPE");
  }
  if ((stats.mode & 0o777) !== DIRECTORY_MODE) {
    throw makeRealmError("POLICY_DENIED");
  }
}

// The path must already be in canonical absolute form: absolute, normalized, with no
// trailing separator unless it is "/". Anything else (relative, dot or dot-dot segments,
// doubled separators) is SCHEMA_INVALID, so callers resolve aliases before deriving an id.
function assertNormalizedAbsolutePath(path: string): void {
  if (typeof path !== "string" || path.length === 0) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (!posix.isAbsolute(path) || posix.normalize(path) !== path) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (path !== "/" && path.endsWith("/")) {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

// graphId and runtimeId are opaque to the registry, but they must be present: an empty or
// non-string value is SCHEMA_INVALID.
function assertOpaqueId(value: unknown): void {
  if (typeof value !== "string" || value.length === 0) {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

function isIdenticalEntry(left: WorktreeEntry, right: WorktreeEntry): boolean {
  // The schema field has the literal type 1, so comparing the fields directly
  // reads as a tautology to static analysis. Compare through number-typed
  // locals instead; the check itself stays in place.
  const leftSchema: number = left.schema;
  const rightSchema: number = right.schema;
  return (
    leftSchema === rightSchema &&
    left.worktreeId === right.worktreeId &&
    left.graphId === right.graphId &&
    left.runtimeId === right.runtimeId &&
    left.sessionId === right.sessionId &&
    left.worktreeRoot === right.worktreeRoot &&
    left.sandboxName === right.sandboxName &&
    left.dev === right.dev &&
    left.ino === right.ino
  );
}

function parseEntry(text: string, worktreeId: string): WorktreeEntry {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const entry = entryFrom(parsed);
  if (entry.worktreeId !== worktreeId) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (sessionIdOfWorkspace(entry.worktreeRoot) !== worktreeId) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (entry.sessionId !== worktreeId) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (entry.sandboxName !== sandboxNameOfSession(worktreeId)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return entry;
}

// The exact field set and the field types. Anything else is SCHEMA_INVALID.
function entryFrom(value: unknown): WorktreeEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const fields = value as Record<string, unknown>;
  if (Object.keys(fields).sort().join(",") !== ENTRY_FIELDS) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const { schema, worktreeId, graphId, runtimeId, sessionId, worktreeRoot, sandboxName, dev, ino } =
    fields;
  if (
    schema !== ENTRY_SCHEMA ||
    typeof worktreeId !== "string" ||
    typeof graphId !== "string" ||
    typeof runtimeId !== "string" ||
    typeof sessionId !== "string" ||
    typeof worktreeRoot !== "string" ||
    typeof sandboxName !== "string" ||
    typeof dev !== "number" ||
    typeof ino !== "number" ||
    !Number.isSafeInteger(dev) ||
    !Number.isSafeInteger(ino)
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return {
    schema: ENTRY_SCHEMA,
    worktreeId,
    graphId,
    runtimeId,
    sessionId,
    worktreeRoot,
    sandboxName,
    dev,
    ino,
  };
}
