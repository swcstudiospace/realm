// Graph event log for the multi-worktree substrate (SPE-40639).
//
// One append-only JSONL file per graph: <stateDir>/graph-events/<graphId>.jsonl.
// Each line is one claimed worktree transition with its per-worktree monotonic seq.
// The log is the source of truth; the loop context is derived from it on every read.
//
// Write protocol (same shape as src/audit/log.ts, adapted: no hash chain here).
// Validation runs first: graphId, worktreeId, the from->to edge against the
// graph-states allow-list, and the optional cause are all checked before any
// directory or file is touched, so a rejected append writes zero bytes. The
// directory is created 0700 and lstat-checked to be a real directory (a symlink
// is refused); the file is opened O_APPEND|O_NOFOLLOW|O_NONBLOCK, first with
// O_CREAT|O_EXCL so a new file owes a directory fsync, falling back to a plain
// open on EEXIST so a file removed in between fails instead of being recreated
// without that fsync. The mode is forced to 0600 after open so a umask cannot
// widen it. The line is written with a loop, then fsync; a fresh file is
// followed by a directory fsync. A crash between an earlier append's bytes can
// leave a last line with no newline, so when the existing tail lacks one the
// newline is prefixed in the same write as the new line, keeping both parseable.
//
// Read model (in-memory return only, by choice). readLoopContext recomputes the
// context from the log and returns it; it never writes a cached file, so there
// is no derived artifact to hand-edit, go stale, or reconcile. Reads never
// create anything: a missing log is a valid empty graph. A line that fails to
// parse or validate (a torn tail, never a hand edit) is skipped, so one bad
// line cannot brick the read; the unterminated tail chunk is always dropped.
//
// Root derivation from the per-worktree latest `to` (documented rules):
//   empty log -> idle (empty is valid, and the only idle case);
//   any latest conflicted -> conflicted;
//   every latest completed (non-empty) -> reconciled;
//   any latest running, reconciling or waiting -> progressing;
//   any latest paused -> degraded (there is no degraded worktree state;
//     paused is the impaired marker);
//   anything else (queued or failed markers only, in any mix) -> progressing:
//     failed is per-worktree and never promotes to degraded, and a non-empty
//     log is never idle, so outstanding work reads as progressing.
//
// Seq is per worktree: the next append for a worktree takes one plus its
// highest complete seq (1 when it has none). lastSeq is the highest seq over
// all worktrees (0 when empty). Appends for one graph must be serialized
// externally: two concurrent readers of one tail would assign one seq twice.
// The single O_APPEND write keeps each line itself atomic; concurrent writers
// cannot interleave bytes, only duplicate seqs.
// only catalogue code this module throws (fail-closed; a late fsync failure
// may still leave the line durable, so a caller must readLoopContext before
// retrying an append rather than blindly repeating it). LOCK_CONFLICT and
// TOOL_TIMEOUT are in the allowed set but unused: this module takes no locks
// and waits on nothing. No process.env is read; stateDir arrives as an arg.

import { Buffer } from "node:buffer";
import {
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { makeRealmError } from "../core/errors.js";
import { isLegalTransition, type GraphState, type RootState } from "./graph-states.js";
import { mirrorGraphTransition } from "./graph-continuum-adapter.js";

export type { GraphState, RootState } from "./graph-states.js";

export interface GraphEventInput {
  readonly worktreeId: string;
  readonly from: GraphState;
  readonly to: GraphState;
  readonly cause?: string;
}

export interface GraphEvent {
  readonly seq: number;
  readonly graphId: string;
  readonly worktreeId: string;
  readonly from: GraphState;
  readonly to: GraphState;
  readonly cause?: string;
  readonly at: string;
}

export interface LoopContext {
  readonly graphId: string;
  readonly root: RootState;
  readonly worktrees: Readonly<Record<string, GraphState>>;
  readonly lastSeq: number;
}

// File-name components, same safe set the session store and audit log accept.
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
// Optional cause: short human note, bounded so one line stays small.
const CAUSE_MAX_CHARS = 1024;
// One JSON line must stay well under any pipe or page concern.
const EVENT_LINE_MAX_BYTES = 65536;

const GRAPH_EVENTS_DIR = "graph-events";

function eventsFileOf(stateDir: string, graphId: string): string {
  return join(stateDir, GRAPH_EVENTS_DIR, `${graphId}.jsonl`);
}

function checkId(value: string): boolean {
  return SAFE_ID.test(value);
}

// All input validation, before any filesystem touch. Throws SCHEMA_INVALID.
function validateAppend(graphId: string, input: GraphEventInput): void {
  if (typeof graphId !== "string" || !checkId(graphId)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (typeof input.worktreeId !== "string" || !checkId(input.worktreeId)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (typeof input.from !== "string" || typeof input.to !== "string") {
    throw makeRealmError("SCHEMA_INVALID");
  }
  try {
    if (!isLegalTransition(input.from, input.to)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
  } catch (error: unknown) {
    if (error instanceof Error && error.name === "RealmError") {
      throw error;
    }
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (
    input.cause !== undefined &&
    (typeof input.cause !== "string" || input.cause.length < 1 || input.cause.length > CAUSE_MAX_CHARS)
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

export function appendEvent(stateDir: string, graphId: string, input: GraphEventInput): GraphEvent {
  validateAppend(graphId, input);
  const file = eventsFileOf(stateDir, graphId);
  const prior = readPresentText(file);
  let seq = 1;
  for (const event of parseLogText(graphId, prior)) {
    if (event.worktreeId === input.worktreeId && event.seq >= seq) {
      seq = event.seq + 1;
    }
  }
  const event: GraphEvent = {
    seq,
    graphId,
    worktreeId: input.worktreeId,
    from: input.from,
    to: input.to,
    ...(input.cause === undefined ? {} : { cause: input.cause }),
    at: new Date().toISOString(),
  };
  const text = JSON.stringify(event);
  if (Buffer.byteLength(text, "utf8") > EVENT_LINE_MAX_BYTES) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  appendLine(file, text, prior);
  // Continuum mirror (Graph Phase Continuum Wave 5, strangler seam). Note:
  // the env flag is read inside the adapter module (REALM_CONTINUUM_ADAPTER),
  // which preserves this module's own no-env property as far as the hook
  // allows. Mirror failures never throw into the log.
  try {
    mirrorGraphTransition(event);
  } catch {
    // Advisory dual-write under the strangler rule; the JSONL log stands.
  }
  return event;
}

export function readLoopContext(stateDir: string, graphId: string): LoopContext {
  if (typeof graphId !== "string" || !checkId(graphId)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const events = parseLogText(graphId, readPresentText(eventsFileOf(stateDir, graphId)));
  const worktrees: Record<string, GraphState> = {};
  let lastSeq = 0;
  for (const event of events) {
    worktrees[event.worktreeId] = event.to;
    if (event.seq > lastSeq) {
      lastSeq = event.seq;
    }
  }
  return { graphId, root: deriveRoot(Object.values(worktrees)), worktrees, lastSeq };
}

function deriveRoot(latests: GraphState[]): RootState {
  if (latests.length === 0) {
    return "idle";
  }
  if (latests.some((state) => state === "conflicted")) {
    return "conflicted";
  }
  if (latests.every((state) => state === "completed")) {
    return "reconciled";
  }
  if (latests.some((state) => state === "running" || state === "reconciling" || state === "waiting")) {
    return "progressing";
  }
  if (latests.some((state) => state === "paused")) {
    return "degraded";
  }
  return "progressing";
}

// Complete lines only: the chunk after the last newline is either the empty
// artifact of a terminated file or a torn tail, and both are dropped. A middle
// line that fails to parse or validate is skipped, never fatal.
function parseLogText(graphId: string, text: string): GraphEvent[] {
  const events: GraphEvent[] = [];
  if (text === "") {
    return events;
  }
  const chunks = text.split("\n");
  for (let index = 0; index < chunks.length - 1; index++) {
    const event = parseLine(graphId, chunks[index] ?? "");
    if (event !== undefined) {
      events.push(event);
    }
  }
  return events;
}

function parseLine(graphId: string, line: string): GraphEvent | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  if (record["graphId"] !== undefined && record["graphId"] !== graphId) {
    return undefined;
  }
  const seq = record["seq"];
  const worktreeId = record["worktreeId"];
  const from = record["from"];
  const to = record["to"];
  const cause = record["cause"];
  const at = record["at"];
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1 || seq > Number.MAX_SAFE_INTEGER) {
    return undefined;
  }
  if (typeof worktreeId !== "string" || !checkId(worktreeId)) {
    return undefined;
  }
  if (typeof from !== "string" || typeof to !== "string") {
    return undefined;
  }
  try {
    if (!isLegalTransition(from as GraphState, to as GraphState)) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  if (cause !== undefined && (typeof cause !== "string" || cause.length < 1 || cause.length > CAUSE_MAX_CHARS)) {
    return undefined;
  }
  if (typeof at !== "string" || at.length === 0) {
    return undefined;
  }
  return {
    seq,
    graphId,
    worktreeId,
    from: from as GraphState,
    to: to as GraphState,
    ...(cause === undefined ? {} : { cause }),
    at,
  };
}

// Reads the whole log; a missing file is the valid empty graph. Anything else
// unreadable (symlink, directory, I/O error) is SCHEMA_INVALID.
function readPresentText(file: string): string {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return "";
    }
    throw makeRealmError("SCHEMA_INVALID");
  }
  try {
    if (!fstatSync(fd).isFile()) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return readFileSync(fd, "utf8");
  } catch (error: unknown) {
    if (error instanceof Error && error.name === "RealmError") {
      throw error;
    }
    throw makeRealmError("SCHEMA_INVALID");
  } finally {
    closeSync(fd);
  }
}

// The O_APPEND single-line publish with the audit log's durability shape.
function appendLine(file: string, text: string, prior: string): void {
  try {
    const dir = dirname(file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dirStat = lstatSync(dir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const { fd, created } = openEventsFile(file);
    try {
      fchmodSync(fd, 0o600);
      const needsNewline = !created && prior !== "" && !prior.endsWith("\n");
      const payload = Buffer.from(`${needsNewline ? "\n" : ""}${text}\n`, "utf8");
      let written = 0;
      while (written < payload.length) {
        written += writeSync(fd, payload, written, payload.length - written);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (created) {
      syncDirectory(dir);
    }
  } catch (error: unknown) {
    if (error instanceof Error && error.name === "RealmError") {
      throw error;
    }
    throw makeRealmError("SCHEMA_INVALID");
  }
}

// First try O_CREAT|O_EXCL so success proves this call created the file and
// owes a directory fsync; EEXIST falls back to opening the existing file
// without O_CREAT. O_NONBLOCK keeps a FIFO at the path from blocking the open.
function openEventsFile(file: string): { readonly fd: number; readonly created: boolean } {
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  try {
    return { fd: openSync(file, flags | constants.O_CREAT | constants.O_EXCL, 0o600), created: true };
  } catch (error: unknown) {
    if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "EEXIST") {
      throw error;
    }
  }
  return { fd: openSync(file, flags), created: false };
}

function syncDirectory(dir: string): void {
  const dirFd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NONBLOCK);
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}
