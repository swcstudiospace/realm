// The events spool finding of the disk-quotas doctor item (Realm 20, E19). The spool is state Realm owns on disk, so a failing
// spool is reported where the other disk state is, not as a new item (the registered doctor list and its order are a costly
// change, D-44). The finding is read-only: it inspects the events directory and the health file the emitter keeps, and it names
// no path. A healthy or absent spool yields no finding, so the item's text is unchanged for it.
//
//   fail  the events path is not a plain directory, or the emitter's last delivery failed and none has succeeded since
//         (events are being dropped: counted in the metrics, never failing a tool call, but lost to the fabric)
//   warn  the directory or a spool file is readable by other users (they hold 0700 and 0600), or the sequence state is unreadable

import { lstatSync, type Stats } from "node:fs";
import { join } from "node:path";
import { HEALTH_FILE, SEQ_FILE, SPOOL_FILE, SPOOL_ROTATED_FILE, eventsDirOf, readSpoolHealth } from "../events/spool.js";
import type { CheckResult } from "./checks.js";

interface EventSpoolFinding {
  readonly status: "warn" | "fail";
  readonly detail: string;
  readonly fix: string;
}

const UNINSPECTABLE: EventSpoolFinding = {
  status: "warn",
  detail: "event spool: the events directory cannot be inspected",
  fix: "repair the permissions of the events directory under the state directory",
};

function lstatOrUndefined(path: string): Stats | undefined {
  return lstatSync(path, { throwIfNoEntry: false });
}

// Inspects the spool of a state directory. Returns undefined when it is absent or healthy.
export function eventSpoolFinding(stateDir: string): EventSpoolFinding | undefined {
  const dir = eventsDirOf(stateDir);
  let directory: Stats | undefined;
  try {
    directory = lstatOrUndefined(dir);
  } catch {
    return UNINSPECTABLE;
  }
  if (directory === undefined) {
    return undefined;
  }
  if (!directory.isDirectory()) {
    return {
      status: "fail",
      detail: "event spool: the events path is not a plain directory, so no event can be spooled",
      fix: "remove the file or link at the events path under the state directory; the daemon recreates the directory",
    };
  }
  const health = readSpoolHealth(dir);
  if (health?.lastDropAt !== undefined && (health.lastOkAt === undefined || health.lastOkAt < health.lastDropAt)) {
    return {
      status: "fail",
      detail: `event spool: events are being dropped (${String(health.droppedTotal)} so far, last failure ${health.lastDropCategory ?? "unknown"} at ${health.lastDropAt}) and none has been delivered since`,
      fix: "check free space and ownership of the events directory under the state directory; deliveries resume on their own once it is writable",
    };
  }
  let open: readonly string[];
  try {
    open = [dir, ...[SPOOL_FILE, SPOOL_ROTATED_FILE, SEQ_FILE, HEALTH_FILE].map((name) => join(dir, name))].filter((path) => {
      const info = lstatOrUndefined(path);
      return info !== undefined && (info.mode & 0o077) !== 0;
    });
  } catch {
    // An events directory that cannot be searched refuses every entry's stat.
    return UNINSPECTABLE;
  }
  if (open.length > 0) {
    return {
      status: "warn",
      detail: `event spool: ${String(open.length)} spool entr${open.length === 1 ? "y is" : "ies are"} accessible to other users`,
      fix: "chmod the events directory to 0700 and its files to 0600",
    };
  }
  return undefined;
}

// Folds a spool finding into the disk-quotas result: the worse status wins, the detail and the fix are both kept.
export function withEventSpoolFinding(base: CheckResult, finding: EventSpoolFinding | undefined): CheckResult {
  if (finding === undefined) {
    return base;
  }
  const status = base.status === "fail" || finding.status === "fail" ? "fail" : "warn";
  return {
    id: base.id,
    status,
    detail: `${base.detail}; ${finding.detail}`,
    fix: base.fix === null ? finding.fix : `${base.fix}; ${finding.fix}`,
  };
}
