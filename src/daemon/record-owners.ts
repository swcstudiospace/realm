import { isAbsolute, relative, sep } from "node:path";
import type { SessionRecord } from "../contract/validate.js";
import type { ErrorCode } from "../core/errors.js";
import type { SessionStore } from "../session/store.js";
import { codeOf } from "./sessions.js";

// A record as it stood before the reap: the session it names and the workspace it was recorded for.
export interface RecordOwner {
  readonly sessionId: string;
  readonly workspaceRoot: string;
}

// The records the reap is about to delete. A record that cannot be read has no known workspace, so it owns no orphan, and it
// is counted. The code of a read that threw is kept beside the count.
export function captureOwners(store: Pick<SessionStore, "list" | "load">): {
  readonly owners: RecordOwner[];
  readonly unreadable: number;
  readonly unreadableCodes: ErrorCode[];
} {
  const owners: RecordOwner[] = [];
  let unreadable = 0;
  const unreadableCodes: ErrorCode[] = [];
  for (const sessionId of store.list()) {
    let record: SessionRecord | null;
    try {
      record = store.load(sessionId);
    } catch (error: unknown) {
      unreadable += 1;
      unreadableCodes.push(codeOf(error));
      continue;
    }
    if (record === null) {
      unreadable += 1;
    } else {
      owners.push({ sessionId, workspaceRoot: record.workspaceRoot });
    }
  }
  return { owners, unreadable, unreadableCodes };
}

// The session whose recorded workspace contains the path: an owner whose root is the path or one of its ancestors, the longest
// root winning. The comparison is by path segment, so /ws-other is not inside /ws. Undefined when no owner contains it.
export function ownerOfPath(owners: readonly RecordOwner[], path: string): string | undefined {
  let best: RecordOwner | undefined;
  for (const owner of owners) {
    const rel = relative(owner.workspaceRoot, path);
    const contains = rel === "" || (!isAbsolute(rel) && rel.split(sep)[0] !== "..");
    if (contains && (best === undefined || owner.workspaceRoot.length > best.workspaceRoot.length)) {
      best = owner;
    }
  }
  return best?.sessionId;
}
