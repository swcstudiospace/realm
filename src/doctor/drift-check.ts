// The env-drift doctor item (Realm 20 E11, SPE-52110). It reads the drift reports the daemon's sentinel persisted under the state
// directory (src/health/drift-store.ts) and runs no probe: it never touches a sandbox. A drifted report, an unreadable one, and a report
// whose sentinel has gone quiet each warn, and the warning names the session and the drifted dimensions; the values are in
// `realm drift`. It never fails: the sentinel's own surfaces (realm drift exits 1, the status and the metrics carry the verdict) are the
// strict signal, and heal has no repair for drift, so a failure here would be a permanent heal failure. No report at all passes: a
// daemon that has not observed a session yet has recorded nothing to disagree with.

import { realpathSync } from "node:fs";
import { isDriftReportStale, type DriftReport } from "../health/drift.js";
import { listDriftReports, readDriftReport, type DriftReading } from "../health/drift-store.js";
import { sessionIdOfWorkspace } from "../session/paths.js";
import type { CheckResult } from "./checks.js";

export interface DriftCheckOptions {
  readonly stateDir: string;
  // The workspace the doctor is run for. Present, only that workspace's session is judged; absent, every recorded session is.
  readonly workspace?: string;
  readonly now?: () => number;
}

const FIX =
  "realm drift shows each expected and actual value; restart a drifted session (realm down, then realm up) so its sandbox is created again from the pinned image and the current policy; a stale or unreadable report means the sentinel is not running, so check the daemon";

function namesWith(report: DriftReport, status: "drifted" | "unavailable"): string {
  return report.dimensions
    .filter((entry) => entry.status === status)
    .map((entry) => entry.id)
    .join(", ");
}

function workspaceSession(workspace: string): string | undefined {
  try {
    return sessionIdOfWorkspace(realpathSync(workspace));
  } catch {
    // A workspace that does not resolve has no session of its own; the check then judges every recorded session.
    return undefined;
  }
}

export function driftCheck(options: DriftCheckOptions): CheckResult {
  const id = "env-drift" as const;
  const now = (options.now ?? Date.now)();
  const sessionId = options.workspace === undefined ? undefined : workspaceSession(options.workspace);
  let entries: readonly { readonly sessionId: string; readonly reading: DriftReading }[];
  if (sessionId !== undefined) {
    entries = [{ sessionId, reading: readDriftReport(options.stateDir, sessionId) }];
  } else {
    const listed = listDriftReports(options.stateDir);
    if (listed.status === "unreadable") {
      return { id, status: "warn", detail: "the drift report directory cannot be read", fix: "check the state directory's drift directory is readable by this user" };
    }
    entries = listed.entries;
  }
  const present = entries.filter((entry) => entry.reading.status === "present");
  if (present.length === 0 && entries.every((entry) => entry.reading.status === "absent")) {
    return { id, status: "pass", detail: "no drift report is recorded; the daemon's sentinel has not observed a session yet", fix: null };
  }
  const problems: string[] = [];
  for (const entry of entries) {
    if (entry.reading.status === "unreadable") {
      problems.push(`session ${entry.sessionId}: the report cannot be read or does not verify`);
    } else if (entry.reading.status === "present") {
      const { report } = entry.reading;
      if (report.drifted) {
        problems.push(`session ${entry.sessionId} drifted: ${namesWith(report, "drifted")}`);
      } else if (report.dimensions.some((dimension) => dimension.status === "unavailable")) {
        problems.push(`session ${entry.sessionId}: could not read ${namesWith(report, "unavailable")} at the last observation, so it is not shown to match`);
      } else if (isDriftReportStale(report, now)) {
        problems.push(`session ${entry.sessionId}: the report is stale, so the sentinel is not running`);
      }
    }
  }
  if (problems.length > 0) {
    return { id, status: "warn", detail: problems.join("; "), fix: FIX };
  }
  return { id, status: "pass", detail: `${String(present.length)} session(s) match their declared baseline`, fix: null };
}
