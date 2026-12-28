// Realm Continuum delta-thread reconciliation (milestone v19.0, Phase 121): the pure rule that combines the edits
// several delta threads made against one base text of a file. No concurrent edit is ever rejected: disjoint edits
// all apply, and edits whose ranges overlap are combined (each edit's codeblock is added to the source in arrival
// order) with one notice naming the threads. The caller owns I/O, the ledger record and the steering notice; this
// module has no I/O and no clock. See docs/continuum.md.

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
  /** One notice for every combined overlap group; disjoint edits and two inserts at one point make none. */
  readonly notices: readonly ReconcileNotice[];
}

interface Group {
  readonly members: DeltaEdit[];
  start: number;
  end: number;
}

const THREAD_ID_MAX_CHARS = 128;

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

// Two edits overlap when their replacement spans share a character, or an insertion sits inside or on the edge of
// a replaced span. Two insertions at the same point do not overlap: both land, in arrival order, without a notice.
function overlaps(a: DeltaEdit, b: DeltaEdit): boolean {
  const aEmpty = a.start === a.end;
  const bEmpty = b.start === b.end;
  if (aEmpty && bEmpty) {
    return false;
  }
  if (aEmpty) {
    return b.start <= a.start && a.start <= b.end;
  }
  if (bEmpty) {
    return a.start <= b.start && b.start <= a.end;
  }
  return a.start < b.end && b.start < a.end;
}

// Connected components of the overlap relation, in base-text order. An edit joins every overlapping group and
// those groups merge, so a chain of overlaps (or an insertion on a shared boundary) stays one group.
function groupEdits(edits: readonly DeltaEdit[]): Group[] {
  const groups: Group[] = [];
  for (const edit of [...edits].sort(byPosition)) {
    const matching = groups.filter((group) => group.members.some((member) => overlaps(member, edit)));
    const target = matching[0];
    if (target === undefined) {
      groups.push({ members: [edit], start: edit.start, end: edit.end });
      continue;
    }
    target.members.push(edit);
    for (const other of matching.slice(1)) {
      target.members.push(...other.members);
      target.start = Math.min(target.start, other.start);
      target.end = Math.max(target.end, other.end);
      groups.splice(groups.indexOf(other), 1);
    }
    target.start = Math.min(target.start, edit.start);
    target.end = Math.max(target.end, edit.end);
  }
  // Two insertions at one point stay separate groups: the earlier arrival goes first.
  return groups.sort((a, b) => {
    if (a.start !== b.start) {
      return a.start - b.start;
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
  if (typeof base !== "string" || !Array.isArray(edits)) {
    invalid();
  }
  const checked = edits.map((raw) => checkEdit(raw, base.length));
  const seen = new Set<string>();
  for (const edit of checked) {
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
    if (members.length > 1) {
      const threads: string[] = [];
      for (const member of members) {
        if (!threads.includes(member.threadId)) {
          threads.push(member.threadId);
        }
      }
      notices.push({ kind: "overlap", threads, start: group.start, end: group.end });
    }
  }
  text += base.slice(cursor);
  return { text, applied, notices };
}
