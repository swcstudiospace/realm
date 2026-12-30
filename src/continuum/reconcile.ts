// Realm Continuum delta-thread reconciliation (milestone v19.0, Phase 121): the pure rule that combines the edits
// several delta threads made against one base text of a file. No concurrent edit is ever rejected: disjoint edits
// all apply, and edits whose ranges overlap are combined (each edit's codeblock is added to the source in arrival
// order) with one notice naming the threads when more than one thread is involved. The caller owns I/O, the
// ledger record and the steering notice; this module has no I/O and no clock. See docs/continuum.md.

import { makeRealmError } from "../core/errors.js";
import { isBoundedText } from "./machine.js";

export interface DeltaEdit {
  /** The delta thread (worktree-bound session) that made the edit. */
  readonly threadId: string;
  /** Arrival order across all edits of the file; the tie-break within a thread is the edit's order. */
  readonly seq: number;
  /** Range on the base text this edit replaces ([start, end)); start === end inserts at that point. */
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface ReconcileNotice {
  readonly kind: "overlap";
  /** The threads whose edits overlap, in arrival order. */
  readonly threads: readonly string[];
  /** The combined span on the base text. */
  readonly start: number;
  readonly end: number;
}

export interface ReconcileResult {
  readonly text: string;
  /** The edits in the order their text was placed in the result. */
  readonly applied: readonly DeltaEdit[];
  /** One notice for every combined overlap group spanning more than one thread; same-thread overlaps make none. */
  readonly notices: readonly ReconcileNotice[];
}

interface Group {
  readonly members: DeltaEdit[];
  start: number;
  end: number;
}

const THREAD_ID_MAX_CHARS = 128;
// Input bounds consistent with the bounded-text floors elsewhere in src/continuum: a reconciliation over more
// edits, or more total edit text, than this is malformed and fails closed before any grouping work.
const MAX_EDITS = 1024;
const MAX_TOTAL_TEXT_CHARS = 1_048_576;

function invalid(): never {
  throw makeRealmError("SCHEMA_INVALID");
}

function byArrival(a: DeltaEdit, b: DeltaEdit): number {
  return a.seq !== b.seq ? a.seq - b.seq : a.threadId < b.threadId ? -1 : a.threadId > b.threadId ? 1 : 0;
}

function byPosition(a: DeltaEdit, b: DeltaEdit): number {
  if (a.start !== b.start) {
    return a.start - b.start;
  }
  if (a.end !== b.end) {
    return a.end - b.end;
  }
  return byArrival(a, b);
}

// A well-formed edit against `baseLength`, or SCHEMA_INVALID for anything a JS caller could pass.
function checkEdit(raw: unknown, baseLength: number): DeltaEdit {
  if (typeof raw !== "object" || raw === null) {
    invalid();
  }
  const { threadId, seq, start, end, text } = raw as {
    readonly threadId?: unknown;
    readonly seq?: unknown;
    readonly start?: unknown;
    readonly end?: unknown;
    readonly text?: unknown;
  };
  if (!isBoundedText(threadId, THREAD_ID_MAX_CHARS)) {
    invalid();
  }
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) {
    invalid();
  }
  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    end > baseLength
  ) {
    invalid();
  }
  if (typeof text !== "string") {
    invalid();
  }
  return { threadId, seq, start, end, text };
}

// Whether `edit` overlaps the open group's span. The group's span is the continuous union of its members'
// spans, so a non-empty edit overlaps it exactly when it starts before the span ends (edits arrive in position
// order), and an insertion overlaps it exactly when it sits strictly inside the span. An insertion on a span's
// edge, two insertions at one point, and two spans that only touch therefore stay separate groups.
function overlapsGroup(group: Group, edit: DeltaEdit): boolean {
  if (edit.start === edit.end) {
    return group.start < edit.start && edit.start < group.end;
  }
  return edit.start < group.end;
}

// Connected components of the overlap relation by one sweep in base-text order: only the last group can still
// gain a member, because every later edit starts at or after the current edit's start. A boundary insertion
// never bridges its two neighbours into one group.
function groupEdits(edits: readonly DeltaEdit[]): Group[] {
  const groups: Group[] = [];
  for (const edit of [...edits].sort(byPosition)) {
    const target = groups[groups.length - 1];
    if (target !== undefined && overlapsGroup(target, edit)) {
      target.members.push(edit);
      target.start = Math.min(target.start, edit.start);
      target.end = Math.max(target.end, edit.end);
    } else {
      groups.push({ members: [edit], start: edit.start, end: edit.end });
    }
  }
  // An insertion group at a span's start lands before that span's text; two insertions at one point stay
  // separate groups, and the earlier arrival goes first.
  return groups.sort((a, b) => {
    if (a.start !== b.start) {
      return a.start - b.start;
    }
    const aEmpty = a.start === a.end;
    const bEmpty = b.start === b.end;
    if (aEmpty !== bEmpty) {
      return aEmpty ? -1 : 1;
    }
    return byArrival(earliest(a.members), earliest(b.members));
  });
}

function earliest(members: readonly DeltaEdit[]): DeltaEdit {
  const [first, ...rest] = members;
  if (first === undefined) {
    // Every group is created with one member and only gains more, so an empty group cannot occur.
    throw makeRealmError("INTERNAL_ERROR");
  }
  let best = first;
  for (const member of rest) {
    if (byArrival(member, best) < 0) {
      best = member;
    }
  }
  return best;
}

/**
 * Combines the delta edits several threads made against `base`. Disjoint edits all apply; every overlap group
 * replaces its combined span with each member's text in arrival order, and returns one notice for it. Nothing is
 * rejected for overlapping, every edit's text is in the result, and the same input always yields the same result.
 */
export function reconcileDeltas(base: string, edits: readonly DeltaEdit[]): ReconcileResult {
  if (typeof base !== "string" || !Array.isArray(edits) || edits.length > MAX_EDITS) {
    invalid();
  }
  const checked = edits.map((raw) => checkEdit(raw, base.length));
  const seen = new Set<string>();
  let totalTextChars = 0;
  for (const edit of checked) {
    totalTextChars += edit.text.length;
    if (totalTextChars > MAX_TOTAL_TEXT_CHARS) {
      invalid();
    }
    const key = `${edit.threadId}\u0000${String(edit.seq)}`;
    if (seen.has(key)) {
      // Two edits with one arrival key have no defined order; refuse rather than guess.
      invalid();
    }
    seen.add(key);
  }

  let text = "";
  let cursor = 0;
  const applied: DeltaEdit[] = [];
  const notices: ReconcileNotice[] = [];
  for (const group of groupEdits(checked)) {
    const members = [...group.members].sort(byArrival);
    text += base.slice(cursor, group.start);
    for (const member of members) {
      text += member.text;
    }
    cursor = group.end;
    applied.push(...members);
    const threads: string[] = [];
    for (const member of members) {
      if (!threads.includes(member.threadId)) {
        threads.push(member.threadId);
      }
    }
    // Only a cross-thread overlap is a reconciliation notice; one thread's own overlapping edits are not.
    if (threads.length > 1) {
      notices.push({ kind: "overlap", threads, start: group.start, end: group.end });
    }
  }
  text += base.slice(cursor);
  return { text, applied, notices };
}
