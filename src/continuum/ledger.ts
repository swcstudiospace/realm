// The continuum ledger and node API. One append-only JSONL file per graph,
// <stateDir>/continuum/graphs/<graphId>/ledger.jsonl, is the only record of node state: state is replayed from it, so a
// restart loses nothing and a transition exists once its line is written and synced. See docs/continuum.md.
//
// A write takes the graph's cross-process lock, replays what other writers appended, applies the phase machine to the
// node's current state and only then appends, so a stale caller is refused and writes nothing. A last line with no
// newline was never committed: readers ignore it and the next writer cuts it off. A complete line that does not replay
// makes its graph unreadable (SCHEMA_INVALID); it is never skipped.

import { Buffer } from "node:buffer";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { makeRealmError } from "../core/errors.js";
import { withTimeout } from "../core/timeout.js";
import { errnoOf } from "../fs/canonicalize.js";
import { acquireSessionLock, releaseSessionLock } from "../session/checkpoint-lock.js";
import { isBoundedText, isInstant, parseEvent, transition, type NodePhase, type PhaseEvent, type PhaseState } from "./machine.js";
import type { DeltaEdit, ReconcileNotice } from "./reconcile.js";

export interface PhaseTransition {
  /** 1-based and contiguous per node. */
  readonly seq: number;
  readonly from: PhaseState;
  readonly to: PhaseState;
  readonly at: string;
  readonly event: PhaseEvent;
}

export interface ContinuumNode extends NodePhase {
  readonly graphId: string;
  readonly nodeId: string;
  readonly title: string;
  readonly owner: string;
  readonly history: readonly PhaseTransition[];
}

export interface ContinuumOptions {
  readonly stateDir: string;
  /**
   * Whether an evidence ref names evidence that exists and passes for this node. The ledger never produces evidence
   * itself, so without a resolver every LAND is refused.
   */
  readonly resolveEvidence?: (evidenceRef: string, node: ContinuumNode) => boolean | Promise<boolean>;
  readonly evidenceTimeoutMs?: number;
}

// A reconciliation notice on the ledger (v19.0, FAB-08): graph = project, node = file. It records the applied edits
// and the threads involved without changing the phase state of any node.
export interface ContinuumReconcileApplied {
  readonly threadId: string;
  readonly seq: number;
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface ContinuumReconcileOverlap {
  readonly threads: readonly string[];
  readonly start: number;
  readonly end: number;
}

export interface ContinuumReconcileNotice {
  readonly kind: "notice";
  readonly notice: "reconcile";
  readonly nodeId: string;
  readonly at: string;
  readonly threads: readonly string[];
  readonly applied: readonly ContinuumReconcileApplied[];
  readonly overlaps: readonly ContinuumReconcileOverlap[];
  readonly summary: string;
}

// A delta-thread state notice on the ledger (v19.0, FAB-05): graph = project graph, node = thread id.
export interface ContinuumThreadStateNotice {
  readonly kind: "notice";
  readonly notice: "thread-state";
  readonly nodeId: string;
  readonly at: string;
  readonly threadId: string;
  readonly graphId: string;
  readonly sessionId: string;
  readonly worktreeRoot: string;
  readonly state: string;
}

export type ContinuumNoticeRecord = ContinuumReconcileNotice | ContinuumThreadStateNotice;

export interface ReconcileNoticeInput {
  readonly file: string;
  readonly threads: readonly string[];
  readonly applied: readonly DeltaEdit[];
  readonly overlaps: readonly ReconcileNotice[];
  readonly summary: string;
}

export interface ThreadStateNoticeInput {
  readonly threadId: string;
  readonly sessionId: string;
  readonly worktreeRoot: string;
  readonly state: string;
}

export interface Continuum {
  /** Creates a proposed node. Repeating it with the same title and owner returns the node as it is. */
  propose(graphId: string, nodeId: string, about: { readonly title: string; readonly owner: string }): ContinuumNode;
  activate(graphId: string, nodeId: string): ContinuumNode;
  gate(graphId: string, nodeId: string, question: string): ContinuumNode;
  approve(graphId: string, nodeId: string, note?: string): ContinuumNode;
  reject(graphId: string, nodeId: string, reason: string): ContinuumNode;
  /** HOLD, or BLOCK when `blocked`. No event leaves the hold before `notBefore`. */
  hold(
    graphId: string,
    nodeId: string,
    hold: { readonly reason: string; readonly blocked?: boolean; readonly notBefore?: string },
  ): ContinuumNode;
  resume(graphId: string, nodeId: string): ContinuumNode;
  repropose(graphId: string, nodeId: string, note?: string): ContinuumNode;
  land(graphId: string, nodeId: string, evidenceRef: string): Promise<ContinuumNode>;
  node(graphId: string, nodeId: string): ContinuumNode | undefined;
  /** The nodes of one graph, in proposal order. */
  graph(graphId: string): ContinuumNode[];
  graphs(): string[];
  /** Appends one reconciliation notice (graph = project, node = file) under the graph lock. */
  recordReconcileNotice(graphId: string, input: ReconcileNoticeInput): ContinuumReconcileNotice;
  /** Appends one thread-state notice (graph = project graph, node = thread id) under the graph lock. */
  recordThreadStateNotice(graphId: string, input: ThreadStateNoticeInput): ContinuumThreadStateNotice;
  /** Notices of one graph, optionally narrowed to one node, in ledger order. */
  notices(graphId: string, nodeId?: string): ContinuumNoticeRecord[];
}

type LedgerRecord =
  | { readonly kind: "node"; readonly nodeId: string; readonly title: string; readonly owner: string; readonly at: string }
  | ({ readonly kind: "transition"; readonly nodeId: string } & PhaseTransition)
  | ContinuumNoticeRecord;

interface StoredNode {
  readonly title: string;
  readonly owner: string;
  phase: NodePhase;
  readonly history: PhaseTransition[];
}

// What has been replayed of one ledger file: `offset` is the end of the last complete line read.
interface Replay {
  readonly ino: number;
  offset: number;
  readonly nodes: Map<string, StoredNode>;
  readonly notices: ContinuumNoticeRecord[];
}

// Graph and node ids become file names, flow subjects and ledger keys.
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const ABOUT_MAX_CHARS = 200;
const EVIDENCE_TIMEOUT_MS = 10_000;
const LEDGER_FILE = "ledger.jsonl";
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const NOTICE_NODE_MAX_CHARS = 4096;
const NOTICE_SUMMARY_MAX_CHARS = 1024;
const NOTICE_TEXT_MAX_CHARS = 1_048_576;
const NOTICE_MAX_EDITS = 1024;

function checkId(value: string): void {
  // RegExp.test coerces: a JS caller passing a number or an array would otherwise write a ledger line that never replays.
  if (typeof value !== "string" || !SAFE_ID.test(value)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

function noticeThreads(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > NOTICE_MAX_EDITS) {
    return undefined;
  }
  const threads: string[] = [];
  for (const threadId of raw) {
    if (!isBoundedText(threadId, 128) || threads.includes(threadId)) {
      return undefined;
    }
    threads.push(threadId);
  }
  return threads;
}

function parseNotice(raw: Record<string, unknown>): ContinuumNoticeRecord | undefined {
  const { notice, nodeId, at, threads, applied, overlaps, summary, threadId, graphId, sessionId, worktreeRoot, state } = raw;
  if (!isInstant(at) || !isBoundedText(nodeId, NOTICE_NODE_MAX_CHARS)) {
    return undefined;
  }
  if (notice === "thread-state") {
    if (
      !SAFE_ID.test(nodeId) ||
      !isBoundedText(threadId, 128) ||
      !SAFE_ID.test(threadId) ||
      !isBoundedText(graphId, 128) ||
      !isBoundedText(sessionId, 128) ||
      !SAFE_ID.test(sessionId) ||
      !isBoundedText(worktreeRoot, NOTICE_NODE_MAX_CHARS) ||
      !isBoundedText(state, 64)
    ) {
      return undefined;
    }
    return { kind: "notice", notice: "thread-state", nodeId, at, threadId, graphId, sessionId, worktreeRoot, state };
  }
  if (notice !== "reconcile") {
    return undefined;
  }
  const checkedThreads = noticeThreads(threads);
  if (
    checkedThreads === undefined ||
    !Array.isArray(applied) ||
    applied.length > NOTICE_MAX_EDITS ||
    !isBoundedText(summary, NOTICE_SUMMARY_MAX_CHARS)
  ) {
    return undefined;
  }
  const checkedApplied: ContinuumReconcileApplied[] = [];
  let totalText = 0;
  for (const item of applied) {
    if (typeof item !== "object" || item === null) {
      return undefined;
    }
    const { threadId: editThread, seq, start, end, text } = item as Record<string, unknown>;
    if (
      !isBoundedText(editThread, 128) ||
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
      text.length > NOTICE_TEXT_MAX_CHARS
    ) {
      return undefined;
    }
    totalText += text.length;
    if (totalText > NOTICE_TEXT_MAX_CHARS) {
      return undefined;
    }
    checkedApplied.push({ threadId: editThread, seq, start, end, text });
  }
  if (!Array.isArray(overlaps) || overlaps.length > NOTICE_MAX_EDITS) {
    return undefined;
  }
  const checkedOverlaps: ContinuumReconcileOverlap[] = [];
  for (const item of overlaps) {
    if (typeof item !== "object" || item === null) {
      return undefined;
    }
    const { threads: overlapThreads, start, end } = item as Record<string, unknown>;
    const checked = noticeThreads(overlapThreads);
    if (
      checked === undefined ||
      typeof start !== "number" ||
      typeof end !== "number" ||
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start
    ) {
      return undefined;
    }
    checkedOverlaps.push({ threads: checked, start, end });
  }
  return {
    kind: "notice",
    notice: "reconcile",
    nodeId,
    at,
    threads: checkedThreads,
    applied: checkedApplied,
    overlaps: checkedOverlaps,
    summary,
  };
}

// Applies one complete ledger line to the replayed state; false when the line does not follow from it.
function replayLine(replay: Replay, line: string): boolean {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return false;
  }
  if (typeof raw !== "object" || raw === null) {
    return false;
  }
  const fields = raw as Record<string, unknown>;
  const { kind, nodeId, title, owner, at, seq, from, to, event } = fields;
  if (kind === "notice") {
    const notice = parseNotice(fields);
    if (notice === undefined) {
      return false;
    }
    replay.notices.push(notice);
    return true;
  }
  if (typeof nodeId !== "string" || !SAFE_ID.test(nodeId) || !isInstant(at)) {
    return false;
  }
  const node = replay.nodes.get(nodeId);
  if (kind === "node") {
    if (node !== undefined || !isBoundedText(title, ABOUT_MAX_CHARS) || !isBoundedText(owner, ABOUT_MAX_CHARS)) {
      return false;
    }
    replay.nodes.set(nodeId, { title, owner, phase: { state: "proposed" }, history: [] });
    return true;
  }
  const parsed = parseEvent(event);
  if (kind !== "transition" || node === undefined || parsed === undefined) {
    return false;
  }
  const next = transition(node.phase, parsed, at);
  if (next === undefined || seq !== node.history.length + 1 || from !== node.phase.state || to !== next.state) {
    return false;
  }
  node.history.push({ seq, from: node.phase.state, to: next.state, at, event: parsed });
  node.phase = next;
  return true;
}

function viewOf(graphId: string, nodeId: string, stored: StoredNode): ContinuumNode {
  return { graphId, nodeId, title: stored.title, owner: stored.owner, ...stored.phase, history: stored.history.slice() };
}

function syncDirectory(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// Creates the graph directory 0700 and syncs every parent that gained an entry.
function ensureDirectory(dir: string): void {
  let first: string | undefined;
  try {
    first = mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  } catch (error) {
    // A file or a dangling link where a directory belongs is the same malformed state a read refuses.
    if (["EEXIST", "ENOTDIR", "ENOENT"].includes(errnoOf(error) ?? "")) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    throw error;
  }
  if (first !== undefined) {
    for (let made = dir; made.length >= first.length; made = dirname(made)) {
      syncDirectory(dirname(made));
    }
  }
  if (!lstatSync(dir).isDirectory()) {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

export function openContinuum(options: ContinuumOptions): Continuum {
  const root = join(resolve(options.stateDir), "continuum", "graphs");
  const replays = new Map<string, Replay>();

  // Brings the replay of one graph up to date with its file. A graph with no ledger file has no nodes.
  function refresh(graphId: string): { readonly replay: Replay; readonly size: number } {
    checkId(graphId);
    let fd: number;
    try {
      fd = openSync(join(root, graphId, LEDGER_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (errnoOf(error) !== "ENOENT") {
        throw makeRealmError("SCHEMA_INVALID");
      }
      replays.delete(graphId);
      return { replay: { ino: 0, offset: 0, nodes: new Map(), notices: [] }, size: 0 };
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      let replay = replays.get(graphId);
      if (replay === undefined || replay.ino !== stat.ino || stat.size < replay.offset) {
        replay = { ino: stat.ino, offset: 0, nodes: new Map(), notices: [] };
      }
      const tail = Buffer.alloc(stat.size - replay.offset);
      let read = 0;
      while (read < tail.length) {
        const bytes = readSync(fd, tail, read, tail.length - read, replay.offset + read);
        if (bytes === 0) {
          break;
        }
        read += bytes;
      }
      const end = tail.subarray(0, read).lastIndexOf("\n") + 1;
      // Dropped first, so a ledger that stops replaying part way is never served half applied.
      replays.delete(graphId);
      for (const line of tail.toString("utf8", 0, end).split("\n").slice(0, -1)) {
        if (!replayLine(replay, line)) {
          throw makeRealmError("SCHEMA_INVALID");
        }
      }
      replay.offset += end;
      replays.set(graphId, replay);
      return { replay, size: stat.size };
    } finally {
      closeSync(fd);
    }
  }

  // Appends one line and syncs it. `committed` is where the last complete line ends: anything after it is cut first.
  function append(dir: string, record: LedgerRecord, committed: number, size: number): void {
    try {
      const fd = openSync(
        join(dir, LEDGER_FILE),
        constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        FILE_MODE,
      );
      try {
        fchmodSync(fd, FILE_MODE);
        if (size > committed) {
          ftruncateSync(fd, committed);
        }
        const line = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
        let written = 0;
        while (written < line.length) {
          written += writeSync(fd, line, written, line.length - written);
        }
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (size === 0) {
        syncDirectory(dir);
      }
    } catch {
      // The line may be on disk without being durable, so a caller reads the node again before it retries.
      throw makeRealmError("WRITE_NOT_ATOMIC");
    }
  }

  // Runs `decide` on the node's current state under the graph lock and appends the record it returns.
  function write(
    graphId: string,
    nodeId: string,
    decide: (node: StoredNode | undefined) => LedgerRecord | undefined,
  ): ContinuumNode {
    const dir = join(root, graphId);
    ensureDirectory(dir);
    const lock = acquireSessionLock(dir);
    let result: ContinuumNode;
    try {
      const { replay, size } = refresh(graphId);
      const record = decide(replay.nodes.get(nodeId));
      if (record !== undefined) {
        append(dir, record, replay.offset, size);
      }
      const stored = refresh(graphId).replay.nodes.get(nodeId);
      if (stored === undefined) {
        throw makeRealmError("WRITE_NOT_ATOMIC");
      }
      result = viewOf(graphId, nodeId, stored);
    } catch (error) {
      releaseSessionLock(lock);
      throw error;
    }
    const released = releaseSessionLock(lock);
    if (!released.ok) {
      throw released.error;
    }
    return result;
  }

  // Appends one notice under the graph's cross-process lock, replaying and committing like a node transition.
  function appendNotice(graphId: string, record: ContinuumNoticeRecord): void {
    checkId(graphId);
    const dir = join(root, graphId);
    ensureDirectory(dir);
    const lock = acquireSessionLock(dir);
    try {
      const { replay, size } = refresh(graphId);
      append(dir, record, replay.offset, size);
      refresh(graphId);
    } catch (error) {
      releaseSessionLock(lock);
      throw error;
    }
    const released = releaseSessionLock(lock);
    if (!released.ok) {
      throw released.error;
    }
  }

  function recordNotice(graphId: string, record: ContinuumNoticeRecord): ContinuumNoticeRecord {
    checkId(graphId);
    if (!isBoundedText(record.nodeId, NOTICE_NODE_MAX_CHARS) || !isInstant(record.at) || parseNotice(record as unknown as Record<string, unknown>) === undefined) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    appendNotice(graphId, record);
    return record;
  }

  function node(graphId: string, nodeId: string): ContinuumNode | undefined {
    checkId(nodeId);
    const stored = refresh(graphId).replay.nodes.get(nodeId);
    return stored === undefined ? undefined : viewOf(graphId, nodeId, stored);
  }

  // `expectedSeq` pins the node to the history the caller looked at.
  function send(graphId: string, nodeId: string, input: PhaseEvent, expectedSeq?: number): ContinuumNode {
    const event = parseEvent(input);
    if (event === undefined) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    if (node(graphId, nodeId) === undefined) {
      throw makeRealmError("REALM_INVALID_TRANSITION");
    }
    return write(graphId, nodeId, (stored) => {
      const at = new Date().toISOString();
      const next = stored === undefined ? undefined : transition(stored.phase, event, at);
      if (stored === undefined || next === undefined || (expectedSeq !== undefined && stored.history.length !== expectedSeq)) {
        throw makeRealmError("REALM_INVALID_TRANSITION");
      }
      return { kind: "transition", nodeId, seq: stored.history.length + 1, from: stored.phase.state, to: next.state, at, event };
    });
  }

  return {
    propose(graphId, nodeId, { title, owner }) {
      checkId(graphId);
      checkId(nodeId);
      if (!isBoundedText(title, ABOUT_MAX_CHARS) || !isBoundedText(owner, ABOUT_MAX_CHARS)) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      return write(graphId, nodeId, (stored) => {
        if (stored === undefined) {
          return { kind: "node", nodeId, title, owner, at: new Date().toISOString() };
        }
        if (stored.title !== title || stored.owner !== owner) {
          throw makeRealmError("REALM_INVALID_TRANSITION");
        }
        return undefined;
      });
    },
    activate: (graphId, nodeId) => send(graphId, nodeId, { type: "ACTIVATE" }),
    gate: (graphId, nodeId, question) => send(graphId, nodeId, { type: "GATE", question }),
    approve: (graphId, nodeId, note) =>
      send(graphId, nodeId, { type: "GATE_APPROVE", ...(note === undefined ? {} : { note }) }),
    reject: (graphId, nodeId, reason) => send(graphId, nodeId, { type: "GATE_REJECT", reason }),
    hold: (graphId, nodeId, { reason, blocked, notBefore }) =>
      send(graphId, nodeId, {
        type: blocked === true ? "BLOCK" : "HOLD",
        reason,
        ...(notBefore === undefined ? {} : { notBefore }),
      }),
    resume: (graphId, nodeId) => send(graphId, nodeId, { type: "RESUME" }),
    repropose: (graphId, nodeId, note) =>
      send(graphId, nodeId, { type: "REPROPOSE", ...(note === undefined ? {} : { note }) }),
    async land(graphId, nodeId, evidenceRef) {
      const event = parseEvent({ type: "LAND", evidenceRef });
      if (event === undefined) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      const seen = node(graphId, nodeId);
      const resolveEvidence = options.resolveEvidence;
      if (seen?.state !== "active" || resolveEvidence === undefined) {
        throw makeRealmError("REALM_INVALID_TRANSITION");
      }
      // Resolved before the lock is taken; the node must then still be the one the evidence was checked for.
      // A rejection after the timeout is already handled: withTimeout's Promise.race stays subscribed to the resolver.
      const resolved = await withTimeout(
        Promise.resolve().then(() => resolveEvidence(evidenceRef, seen)),
        options.evidenceTimeoutMs ?? EVIDENCE_TIMEOUT_MS,
        "TOOL_TIMEOUT",
      );
      if (!resolved) {
        throw makeRealmError("REALM_INVALID_TRANSITION");
      }
      return send(graphId, nodeId, event, seen.history.length);
    },
    node,
    graph(graphId) {
      return [...refresh(graphId).replay.nodes].map(([nodeId, stored]) => viewOf(graphId, nodeId, stored));
    },
    recordReconcileNotice(graphId, input) {
      if (!isBoundedText(input.file, NOTICE_NODE_MAX_CHARS) || !isBoundedText(input.summary, NOTICE_SUMMARY_MAX_CHARS)) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      if (input.threads.length === 0 || input.applied.length === 0) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      const notice: ContinuumReconcileNotice = {
        kind: "notice",
        notice: "reconcile",
        nodeId: input.file,
        at: new Date().toISOString(),
        threads: [...input.threads],
        applied: input.applied.map((edit) => ({ threadId: edit.threadId, seq: edit.seq, start: edit.start, end: edit.end, text: edit.text })),
        overlaps: input.overlaps.map((overlap) => ({ threads: [...overlap.threads], start: overlap.start, end: overlap.end })),
        summary: input.summary,
      };
      recordNotice(graphId, notice);
      return notice;
    },
    recordThreadStateNotice(graphId, input) {
      const notice: ContinuumThreadStateNotice = {
        kind: "notice",
        notice: "thread-state",
        nodeId: input.threadId,
        at: new Date().toISOString(),
        threadId: input.threadId,
        graphId,
        sessionId: input.sessionId,
        worktreeRoot: input.worktreeRoot,
        state: input.state,
      };
      recordNotice(graphId, notice);
      return notice;
    },
    notices(graphId, nodeId) {
      return refresh(graphId)
        .replay.notices.filter((notice) => nodeId === undefined || notice.nodeId === nodeId)
        .map((notice) =>
          notice.notice === "reconcile"
            ? {
                ...notice,
                threads: [...notice.threads],
                applied: notice.applied.map((edit) => ({ ...edit })),
                overlaps: notice.overlaps.map((overlap) => ({ ...overlap, threads: [...overlap.threads] })),
              }
            : { ...notice },
        );
    },
    graphs() {
      try {
        return readdirSync(root, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && SAFE_ID.test(entry.name))
          .map((entry) => entry.name)
          .sort();
      } catch (error) {
        if (errnoOf(error) === "ENOENT") {
          return [];
        }
        throw makeRealmError("SCHEMA_INVALID");
      }
    },
  };
}
