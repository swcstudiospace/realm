// Delta-thread registry (v19.0, Phase 120, FAB-04..06). A delta thread is a registered
// worktree: the thread id is the worktree id from the worktree registry (the canonical root's
// session id), bound to a project graph, the worktree's session id, its root and a state
// ("active" or "released"). The worktree registry remains the source of truth for the worktree
// binding; this module adds the thread's state sidecar at
// <stateDir>/threads/<threadId>.json (0700 directory, 0600 file, atomic replace) and records
// every state change on the continuum ledger (graph = project graph, node = thread id).
//
// The thread state file holds exactly { schema, threadId, graphId, sessionId, worktreeRoot, state }.
// A worktree entry with no sidecar is a thread still active (the legacy shape). Every read
// verifies the sidecar against the worktree entry, so a copied, renamed or tampered record is
// SCHEMA_INVALID. State transitions never alter the worktree claim lock: the lock stays the
// source of truth for the one live claimant of a worktree.

import { closeSync, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeRealmError } from "../core/errors.js";
import { atomicWriteFile, observeSha256 } from "../fs/atomic-write.js";
import { openCanonical } from "../fs/canonicalize.js";
import { bindRoot } from "../fs/root.js";
import { openContinuum } from "../continuum/ledger.js";
import { isSessionId, recordFileName } from "./paths.js";
import {
  listWorktreeEntryIds,
  readWorktreeEntry,
  registerWorktreeEntry,
  type WorktreeEntry,
} from "./worktree-registry.js";

export type ThreadState = "active" | "released";
export type ThreadMode = "exclusive" | "shared";

export interface ThreadEntry {
  readonly threadId: string;
  readonly graphId: string;
  readonly sessionId: string;
  readonly worktreeRoot: string;
  readonly state: ThreadState;
}

interface StoredThread {
  readonly schema: 1;
  readonly threadId: string;
  readonly graphId: string;
  readonly sessionId: string;
  readonly worktreeRoot: string;
  readonly state: ThreadState;
}

const THREADS_DIR = "threads";
const DIRECTORY_MODE = 0o700;
const ENTRY_SCHEMA = 1;
const ENTRY_FIELDS = "graphId,schema,sessionId,state,threadId,worktreeRoot";
const SAFE_GRAPH_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function threadRegistryDirOf(stateDir: string): string {
  return join(stateDir, THREADS_DIR);
}

function checkGraphId(graphId: string): void {
  if (!SAFE_GRAPH_ID.test(graphId)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

function checkState(value: unknown): asserts value is ThreadState {
  if (value !== "active" && value !== "released") {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

function assertPrivateDirectory(dir: string): void {
  let stats;
  try {
    stats = lstatSync(dir);
  } catch {
    throw makeRealmError("PATH_ESCAPE");
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw makeRealmError("PATH_ESCAPE");
  }
  if ((stats.mode & 0o777) !== DIRECTORY_MODE) {
    throw makeRealmError("POLICY_DENIED");
  }
}

// The state recorded for one worktree entry, verified against it, or null when no sidecar
// exists (the pre-sidecar shape, read as active by callers).
function readStoredState(stateDir: string, entry: WorktreeEntry): ThreadState | null {
  const dir = threadRegistryDirOf(stateDir);
  if (!existsSync(dir)) {
    return null;
  }
  const opened = openCanonical(bindRoot(dir), recordFileName(entry.worktreeId));
  if (opened.status === "absent") {
    return null;
  }
  let text: string;
  try {
    text = readFileSync(opened.fd, "utf8");
  } finally {
    closeSync(opened.fd);
  }
  const stored = parseStored(text, entry.worktreeId);
  if (
    stored.graphId !== entry.graphId ||
    stored.sessionId !== entry.sessionId ||
    stored.worktreeRoot !== entry.worktreeRoot
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return stored.state;
}

function writeStored(stateDir: string, entry: WorktreeEntry, state: ThreadState): void {
  const dir = threadRegistryDirOf(stateDir);
  mkdirSync(dir, { recursive: true, mode: DIRECTORY_MODE });
  assertPrivateDirectory(dir);
  const root = bindRoot(dir);
  const target = join(root.realPath, recordFileName(entry.worktreeId));
  const stored: StoredThread = {
    schema: ENTRY_SCHEMA,
    threadId: entry.worktreeId,
    graphId: entry.graphId,
    sessionId: entry.sessionId,
    worktreeRoot: entry.worktreeRoot,
    state,
  };
  atomicWriteFile(target, `${JSON.stringify(stored, null, 2)}\n`, {
    expectedPriorSha256: observeSha256(target),
  });
}

function parseStored(text: string, threadId: string): StoredThread {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const fields = parsed as Record<string, unknown>;
  if (Object.keys(fields).sort().join(",") !== ENTRY_FIELDS) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const { schema, threadId: storedThreadId, graphId, sessionId, worktreeRoot, state } = fields;
  if (
    schema !== ENTRY_SCHEMA ||
    typeof storedThreadId !== "string" ||
    storedThreadId !== threadId ||
    typeof graphId !== "string" ||
    !SAFE_GRAPH_ID.test(graphId) ||
    typeof sessionId !== "string" ||
    !isSessionId(sessionId) ||
    typeof worktreeRoot !== "string" ||
    worktreeRoot.length === 0
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  checkState(state);
  return { schema: ENTRY_SCHEMA, threadId: storedThreadId, graphId, sessionId, worktreeRoot, state };
}

function entryOf(worktree: WorktreeEntry, state: ThreadState): ThreadEntry {
  return {
    threadId: worktree.worktreeId,
    graphId: worktree.graphId,
    sessionId: worktree.sessionId,
    worktreeRoot: worktree.worktreeRoot,
    state,
  };
}

// Registers a worktree as a delta thread. The worktree binding is registered through the
// worktree registry (same id derivation, alias coalescing and conflict rules); the thread
// state sidecar is written active and the transition is appended to the continuum ledger.
// Repeating the call for the same active thread changes nothing and appends nothing.
export function registerThread(
  stateDir: string,
  worktreeRoot: string,
  graphId: string,
  runtimeId: string,
): ThreadEntry {
  checkGraphId(graphId);
  const worktree = registerWorktreeEntry(stateDir, worktreeRoot, graphId, runtimeId);
  const current = readStoredState(stateDir, worktree);
  if (current === "active") {
    return entryOf(worktree, "active");
  }
  return setThreadState(stateDir, worktree.worktreeId, "active");
}

// The thread for a worktree if one is registered, or null when the id names no worktree.
export function readThreadEntry(stateDir: string, threadId: string): ThreadEntry | null {
  const worktree = readWorktreeEntry(stateDir, threadId);
  if (worktree === null) {
    return null;
  }
  return entryOf(worktree, readStoredState(stateDir, worktree) ?? "active");
}

// Every registered thread, sorted by thread id.
export function listThreadEntries(stateDir: string): ThreadEntry[] {
  const entries: ThreadEntry[] = [];
  for (const threadId of listWorktreeEntryIds(stateDir)) {
    const entry = readThreadEntry(stateDir, threadId);
    if (entry !== null) {
      entries.push(entry);
    }
  }
  return entries;
}

// The thread of one session (its worktree binding), or null when the session is not bound to
// a registered worktree.
export function threadForSession(stateDir: string, sessionId: string): ThreadEntry | null {
  if (!isSessionId(sessionId)) {
    return null;
  }
  const direct = readThreadEntry(stateDir, sessionId);
  if (direct !== null) {
    return direct;
  }
  return listThreadEntries(stateDir).find((entry) => entry.sessionId === sessionId) ?? null;
}

// The thread whose worktree root or session matches this workspace, or null.
function threadForWorkspace(stateDir: string, sessionId: string, worktreeRoot: string): ThreadEntry | null {
  const direct = threadForSession(stateDir, sessionId);
  if (direct !== null && direct.worktreeRoot === worktreeRoot) {
    return direct;
  }
  return listThreadEntries(stateDir).find((entry) => entry.worktreeRoot === worktreeRoot || entry.sessionId === sessionId) ?? null;
}

// Sets a thread's state and appends the change to the continuum ledger. A repeated state
// writes nothing. The worktree must be registered; an unknown thread is SCHEMA_INVALID.
export function setThreadState(stateDir: string, threadId: string, state: ThreadState): ThreadEntry {
  checkState(state);
  const worktree = readWorktreeEntry(stateDir, threadId);
  if (worktree === null) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  checkGraphId(worktree.graphId);
  const stored = readStoredState(stateDir, worktree);
  if (stored === state) {
    return entryOf(worktree, state);
  }
  writeStored(stateDir, worktree, state);
  openContinuum({ stateDir }).recordThreadStateNotice(worktree.graphId, {
    threadId: worktree.worktreeId,
    sessionId: worktree.sessionId,
    worktreeRoot: worktree.worktreeRoot,
    state,
  });
  return entryOf(worktree, state);
}

// The shared-worktree rule (FAB-04): a session may share its project's Realm only when
// threads.mode is "shared" and the session is bound to a registered active worktree thread.
// Exclusive mode always returns undefined, so the existing one-live-sandbox-per-pinned-root
// refusal stays in force.
export function sharedThreadOf(
  stateDir: string,
  mode: ThreadMode,
  sessionId: string,
  worktreeRoot: string,
): ThreadEntry | undefined {
  if (mode !== "shared") {
    return undefined;
  }
  const thread = threadForWorkspace(stateDir, sessionId, worktreeRoot);
  return thread?.state === "active" ? thread : undefined;
}
