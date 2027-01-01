// Delta-thread write path (v19.0, Phases 120-122). Every file write of a thread is checked
// against the worktree claim lock (a taken-over claim is LOCK_CONFLICT), and in shared mode
// concurrent edits of one file are reconciled instead of refusing the second writer:
// reconcileDeltas combines every edit against the stored base, the merged text is written
// atomically through lockedWrite, exactly one continuum notice per reconciliation is appended
// to the ledger (graph = project, node = file) and live steering notices are posted to the
// other live threads without delaying or failing the write.

import { makeRealmError } from "../core/errors.js";
import { sha256Hex } from "../fs/atomic-write.js";
import type { SubstrateConfig } from "../knowledge/substrate.js";
import type { Logger } from "../observe/logger.js";
import { threadForSession } from "../session/thread-registry.js";
import { assertWorktreeClaimNotTakenOver } from "../session/worktree-claim.js";
import type { SteeringAuditSink } from "../steering/notices.js";
import { notifyReconciliation } from "../steering/notices.js";
import { openContinuum } from "./ledger.js";
import { reconcileDeltas, type DeltaEdit, type ReconcileNotice } from "./reconcile.js";
import {
  RECONCILE_TEXT_MAX_CHARS,
  readReconcileState,
  writeReconcileState,
  type ReconcileState,
  type StoredReconcileEdit,
} from "./reconcile-store.js";

// The thread binding a file write belongs to; shared turns on continuum reconciliation.
export interface ThreadWriteContext {
  readonly stateDir: string;
  readonly threadId: string;
  readonly graphId: string;
  readonly shared: boolean;
  readonly steering?: SubstrateConfig;
  readonly logger?: Pick<Logger, "warn">;
}

// What the workspace handler passes for one write. The read and atomic locked write callbacks
// are the workspace handler's own, so the write keeps its existing canonicalize, credential,
// lock and atomic-replace order while the continuum module owns the reconciliation decision.
export interface ThreadedWriteInput {
  readonly path: string;
  readonly content: string;
  readonly ifMatchSha256?: string;
  readonly thread: ThreadWriteContext;
  readonly audit: SteeringAuditSink;
  readonly readCurrent: () => { readonly text: string; readonly sha256: string | null } | undefined;
  readonly writeContent: (content: string, ifMatchSha256: string | undefined) => ThreadedWriteResult;
}

export interface ThreadedWriteResult {
  readonly sha256: string;
  readonly bytes: number;
}

// Resolves the session's delta-thread write context on each call, so a thread registered
// after the handle was built is seen. Undefined for a session not bound to a worktree.
export function threadWriteContextOf(
  stateDir: string,
  sessionId: string,
  shared: boolean,
  steering?: SubstrateConfig,
  logger?: Pick<Logger, "warn">,
): ThreadWriteContext | undefined {
  const entry = threadForSession(stateDir, sessionId);
  if (entry === null) {
    return undefined;
  }
  return {
    stateDir,
    threadId: entry.threadId,
    graphId: entry.graphId,
    shared,
    ...(steering === undefined ? {} : { steering }),
    ...(logger === undefined ? {} : { logger }),
  };
}

interface CurrentText {
  readonly text: string;
  readonly sha256: string | null;
}

function codeOf(error: unknown): "INTERNAL_ERROR" | "SCHEMA_INVALID" | "LOCK_CONFLICT" | "POLICY_DENIED" | "REALM_NOT_ACTIVE" | "WRITE_NOT_ATOMIC" {
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    const code = error.code;
    if (
      code === "SCHEMA_INVALID" ||
      code === "LOCK_CONFLICT" ||
      code === "POLICY_DENIED" ||
      code === "REALM_NOT_ACTIVE" ||
      code === "WRITE_NOT_ATOMIC"
    ) {
      return code;
    }
  }
  return "INTERNAL_ERROR";
}

// The minimal single-range delta turning `base` into `next`: the common prefix and suffix
// stay untouched and the differing middle is the edit. Equal texts make an empty insertion at
// the end, which reconciles without replacing anything.
function deltaOf(base: string, next: string, threadId: string, seq: number): StoredReconcileEdit {
  if (base === next) {
    return { threadId, seq, start: base.length, end: base.length, text: "" };
  }
  let prefix = 0;
  const maxPrefix = Math.min(base.length, next.length);
  while (prefix < maxPrefix && base.charCodeAt(prefix) === next.charCodeAt(prefix)) {
    prefix += 1;
  }
  let suffix = 0;
  const maxSuffix = Math.min(base.length, next.length) - prefix;
  while (
    suffix < maxSuffix &&
    base.charCodeAt(base.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)
  ) {
    suffix += 1;
  }
  return {
    threadId,
    seq,
    start: prefix,
    end: base.length - suffix,
    text: next.slice(prefix, next.length - suffix),
  };
}

function uniqueThreads(edits: readonly DeltaEdit[]): string[] {
  const threads: string[] = [];
  for (const edit of edits) {
    if (!threads.includes(edit.threadId)) {
      threads.push(edit.threadId);
    }
  }
  return threads;
}

function summaryOf(applied: readonly DeltaEdit[], overlaps: readonly ReconcileNotice[]): string {
  const threads = uniqueThreads(applied);
  const base = `landed ${String(applied.length)} edit(s) from thread(s) ${threads.join(", ")}`;
  if (overlaps.length === 0) {
    return base;
  }
  return `${base}; combined ${String(overlaps.length)} overlapping range(s) in arrival order`;
}

function stateOf(base: CurrentText, edits: readonly StoredReconcileEdit[], nextSeq: number, lastSha256: string): ReconcileState {
  return {
    schema: 1,
    graphId: "",
    file: "",
    base: base.text,
    baseSha256: base.sha256,
    edits,
    lastSha256,
    nextSeq,
  };
}

function persistState(stateDir: string, graphId: string, file: string, state: ReconcileState): void {
  writeReconcileState(stateDir, { ...state, graphId, file });
}

function emitSteering(
  input: ThreadedWriteInput,
  file: string,
  applied: readonly DeltaEdit[],
  summary: string,
): void {
  const steering = input.thread.steering;
  if (steering === undefined) {
    return;
  }
  const editKey = sha256Hex(
    JSON.stringify({
      graphId: input.thread.graphId,
      file,
      applied: applied.map((edit) => ({ threadId: edit.threadId, seq: edit.seq, start: edit.start, end: edit.end, text: edit.text })),
    }),
  );
  void notifyReconciliation(
    {
      config: steering,
      audit: input.audit,
      ...(input.thread.logger === undefined ? {} : { logger: input.thread.logger }),
    },
    {
      stateDir: input.thread.stateDir,
      graphId: input.thread.graphId,
      file,
      editingThread: input.thread.threadId,
      summary,
      editKey,
    },
  ).catch((error: unknown) => {
    input.thread.logger?.warn("thread.reconcile.notice_failed", { code: codeOf(error) });
  });
}

// Writes one file for a delta thread. Non-shared threads keep the plain locked write; shared
// threads reconcile concurrent edits of the same file through reconcileDeltas.
export function writeAsThread(input: ThreadedWriteInput): ThreadedWriteResult {
  assertWorktreeClaimNotTakenOver(input.thread.stateDir, input.thread.threadId);
  if (!input.thread.shared) {
    return input.writeContent(input.content, input.ifMatchSha256);
  }
  const current = input.readCurrent();
  if (current === undefined || input.content.length > RECONCILE_TEXT_MAX_CHARS) {
    return input.writeContent(input.content, input.ifMatchSha256);
  }
  const state = readReconcileState(input.thread.stateDir, input.thread.graphId, input.path);
  const ifMatch = input.ifMatchSha256;

  let base: CurrentText;
  let edits: StoredReconcileEdit[];
  let nextSeq: number;
  let reconcileNow: boolean;

  if (state === null) {
    if (ifMatch !== undefined && ifMatch !== current.sha256) {
      throw makeRealmError("LOCK_CONFLICT");
    }
    base = current;
    edits = [];
    nextSeq = 1;
    reconcileNow = false;
  } else if (ifMatch !== undefined && ifMatch === state.baseSha256) {
    base = { text: state.base, sha256: state.baseSha256 };
    edits = [...state.edits];
    nextSeq = state.nextSeq;
    reconcileNow = true;
  } else if (ifMatch !== undefined && ifMatch === current.sha256) {
    base = current;
    edits = [];
    nextSeq = state.nextSeq;
    reconcileNow = false;
  } else if (ifMatch !== undefined) {
    throw makeRealmError("LOCK_CONFLICT");
  } else if (current.sha256 === state.lastSha256 && current.text !== "" && !input.content.startsWith(current.text)) {
    // No caller precondition and content that does not extend what is on disk: treat it as a
    // concurrent edit of the stored base rather than silently overwriting the other thread.
    base = { text: state.base, sha256: state.baseSha256 };
    edits = [...state.edits];
    nextSeq = state.nextSeq;
    reconcileNow = true;
  } else {
    base = current;
    edits = [];
    nextSeq = state.nextSeq;
    reconcileNow = false;
  }

  const edit = deltaOf(base.text, input.content, input.thread.threadId, nextSeq);
  const nextStateSeq = nextSeq + 1;
  if (!reconcileNow) {
    const written = input.writeContent(input.content, input.ifMatchSha256);
    persistState(
      input.thread.stateDir,
      input.thread.graphId,
      input.path,
      stateOf(base, [edit], nextStateSeq, written.sha256),
    );
    return written;
  }

  const allEdits: StoredReconcileEdit[] = [...edits, edit];
  const result = reconcileDeltas(base.text, allEdits);
  const merged = result.text;
  if (merged.length > RECONCILE_TEXT_MAX_CHARS) {
    throw makeRealmError("POLICY_DENIED");
  }
  const written = input.writeContent(merged, current.sha256 ?? undefined);
  persistState(
    input.thread.stateDir,
    input.thread.graphId,
    input.path,
    stateOf(base, allEdits, nextStateSeq, written.sha256),
  );
  const threads = uniqueThreads(result.applied);
  const summary = summaryOf(result.applied, result.notices);
  openContinuum({ stateDir: input.thread.stateDir }).recordReconcileNotice(input.thread.graphId, {
    file: input.path,
    threads,
    applied: result.applied,
    overlaps: result.notices,
    summary,
  });
  emitSteering(input, input.path, result.applied, summary);
  return { sha256: written.sha256, bytes: written.bytes };
}
