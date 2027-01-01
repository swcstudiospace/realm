// Per-file reconciliation state for delta threads (v19.0, Phase 121). One JSON file per
// (project graph, workspace-relative file) under
// <stateDir>/continuum/reconcile/ holds the base text the concurrent edits were made against,
// the pending/applied delta edits since that base and the digest of the text last written.
// The store is private (0700 directory, 0600 files) and every write is atomic. It never
// decides a merge: src/continuum/reconcile.ts is the pure rule and src/continuum/thread-write.ts
// is the write-path composition.

import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeRealmError } from "../core/errors.js";
import { atomicWriteFile, observeSha256 } from "../fs/atomic-write.js";
import { openCanonical } from "../fs/canonicalize.js";
import { bindRoot } from "../fs/root.js";

export interface StoredReconcileEdit {
  readonly threadId: string;
  readonly seq: number;
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface ReconcileState {
  readonly schema: 1;
  readonly graphId: string;
  readonly file: string;
  readonly base: string;
  readonly baseSha256: string | null;
  readonly edits: readonly StoredReconcileEdit[];
  readonly lastSha256: string | null;
  readonly nextSeq: number;
}

const RECONCILE_STATE_SCHEMA = 1;
export const RECONCILE_TEXT_MAX_CHARS = 1_048_576;
const RECONCILE_MAX_EDITS = 1024;

const RECONCILE_DIR = "reconcile";
const DIRECTORY_MODE = 0o700;
const ENTRY_FIELDS = "base,baseSha256,edits,file,graphId,lastSha256,nextSeq,schema";
const SHA256 = /^[0-9a-f]{64}$/;

function stateDirOf(stateDir: string): string {
  return join(stateDir, "continuum", RECONCILE_DIR);
}

function stateFileNameOf(graphId: string, file: string): string {
  const digest = createHash("sha256").update(`${graphId}\u0000${file}`, "utf8").digest("hex");
  return `${digest}.json`;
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

function shaOrNull(value: unknown): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value === "string" && SHA256.test(value)) {
    return value;
  }
  throw makeRealmError("SCHEMA_INVALID");
}

function parseEdit(raw: unknown): StoredReconcileEdit {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const fields = raw as Record<string, unknown>;
  if (Object.keys(fields).sort().join(",") !== "end,seq,start,text,threadId") {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const { threadId, seq, start, end, text } = fields;
  if (
    typeof threadId !== "string" ||
    threadId.length === 0 ||
    threadId.length > 128 ||
    typeof seq !== "number" ||
    !Number.isSafeInteger(seq) ||
    seq < 0 ||
    typeof start !== "number" ||
    typeof end !== "number" ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    typeof text !== "string" ||
    text.length > RECONCILE_TEXT_MAX_CHARS
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return { threadId, seq, start, end, text };
}

function parseState(text: string): ReconcileState {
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
  const { schema, graphId, file, base, baseSha256, edits, lastSha256, nextSeq } = fields;
  if (
    schema !== RECONCILE_STATE_SCHEMA ||
    typeof graphId !== "string" ||
    graphId.length === 0 ||
    graphId.length > 128 ||
    typeof file !== "string" ||
    file.length === 0 ||
    typeof base !== "string" ||
    base.length > RECONCILE_TEXT_MAX_CHARS ||
    typeof nextSeq !== "number" ||
    !Number.isSafeInteger(nextSeq) ||
    nextSeq < 0 ||
    !Array.isArray(edits) ||
    edits.length > RECONCILE_MAX_EDITS
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const checkedEdits = edits.map((raw) => parseEdit(raw));
  return {
    schema: RECONCILE_STATE_SCHEMA,
    graphId,
    file,
    base,
    baseSha256: shaOrNull(baseSha256),
    edits: checkedEdits,
    lastSha256: shaOrNull(lastSha256),
    nextSeq,
  };
}

// The stored reconciliation state for one file, or null when the file has none yet.
export function readReconcileState(stateDir: string, graphId: string, file: string): ReconcileState | null {
  const dir = stateDirOf(stateDir);
  if (!existsSync(dir)) {
    return null;
  }
  const opened = openCanonical(bindRoot(dir), stateFileNameOf(graphId, file));
  if (opened.status === "absent") {
    return null;
  }
  let text: string;
  try {
    text = readFileSync(opened.fd, "utf8");
  } finally {
    closeSync(opened.fd);
  }
  const state = parseState(text);
  if (state.graphId !== graphId || state.file !== file) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return state;
}

// Stores one file's reconciliation state atomically under the private directory.
export function writeReconcileState(stateDir: string, state: ReconcileState): void {
  const dir = stateDirOf(stateDir);
  mkdirSync(dir, { recursive: true, mode: DIRECTORY_MODE });
  assertPrivateDirectory(dir);
  const root = bindRoot(dir);
  const target = join(root.realPath, stateFileNameOf(state.graphId, state.file));
  const prior = observeSha256(target);
  // A target that exists but is not a valid record is refused before it is replaced.
  if (prior !== null) {
    readReconcileState(stateDir, state.graphId, state.file);
  }
  const text = `${JSON.stringify(state, null, 2)}\n`;
  atomicWriteFile(target, text, { expectedPriorSha256: prior });
}
