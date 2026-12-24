// The last drift report of each session, persisted under the state directory (Realm 20 E11): <stateDir>/drift/<sessionId>.json, mode
// 0600 in a 0700 directory, replaced atomically so a reader never sees half a report. The file is {"report", "signature"}: the signature
// is the daemon key's over the report digest (src/health/drift-auth.ts), and a report whose signature does not verify is not trusted.
// The daemon's sentinel is the only writer; the
// `realm drift` command and the doctor item read it without a daemon. A report that is absent, unreadable or not a report is a
// typed reading, never a throw and never a pass.

import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeRealmError } from "../core/errors.js";
import { atomicWriteFile, observeSha256 } from "../fs/atomic-write.js";
import { bindRoot } from "../fs/root.js";
import { isSessionId } from "../session/paths.js";
import { isDriftReport, type DriftReport } from "./drift.js";
import { driftSignatureHolds, signDriftDigest } from "./drift-auth.js";

const DRIFT_DIRECTORY = "drift";
const REPORT_SUFFIX = ".json";
const DIRECTORY_MODE = 0o700;

export type DriftReading =
  | { readonly status: "absent" }
  // A file is there and cannot be trusted: unreadable, not JSON, not the report shape, a digest that does not recompute, or a
  // signature the daemon's key did not make.
  | { readonly status: "unreadable" }
  | { readonly status: "present"; readonly report: DriftReport };

function driftDirOf(stateDir: string): string {
  return join(stateDir, DRIFT_DIRECTORY);
}

function fileNameOf(sessionId: string): string {
  if (!isSessionId(sessionId)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return `${sessionId}${REPORT_SUFFIX}`;
}

// Replaces the session's report. A failed write throws; the caller logs it and the sentinel carries on (a report that could not be
// persisted is still in the metrics and the status).
export function writeDriftReport(stateDir: string, report: DriftReport): void {
  const name = fileNameOf(report.sessionId);
  const dir = driftDirOf(stateDir);
  mkdirSync(dir, { recursive: true, mode: DIRECTORY_MODE });
  const target = join(bindRoot(dir).realPath, name);
  const signature = signDriftDigest(stateDir, report.digest);
  atomicWriteFile(target, `${JSON.stringify({ report, signature })}\n`, { expectedPriorSha256: observeSha256(target) });
}

// Removes the session's report: the environment it described is gone, so no reader may take it for the state of a later one. An
// absent file is not an error.
export function removeDriftReport(stateDir: string, sessionId: string): void {
  rmSync(join(driftDirOf(stateDir), fileNameOf(sessionId)), { force: true });
}

function errnoCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

export function readDriftReport(stateDir: string, sessionId: string): DriftReading {
  const name = fileNameOf(sessionId);
  let text: string;
  try {
    text = readFileSync(join(driftDirOf(stateDir), name), "utf8");
  } catch (error: unknown) {
    return errnoCode(error) === "ENOENT" ? { status: "absent" } : { status: "unreadable" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { status: "unreadable" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || Object.keys(parsed).length !== 2) {
    return { status: "unreadable" };
  }
  const report: unknown = Reflect.get(parsed, "report");
  const signature: unknown = Reflect.get(parsed, "signature");
  // A report is bound to the file it is read from (a copy of another session's report is not this session's) and to the daemon that
  // wrote it (a report without a verifying signature was not).
  return isDriftReport(report) &&
    report.sessionId === sessionId &&
    typeof signature === "string" &&
    driftSignatureHolds(stateDir, report.digest, signature)
    ? { status: "present", report }
    : { status: "unreadable" };
}

// Every session with a report file, in session id order. An absent directory lists nothing; an unreadable one is the typed
// "unreadable" so the doctor item can say so instead of passing.
export function listDriftReports(
  stateDir: string,
): { readonly status: "listed"; readonly entries: readonly { readonly sessionId: string; readonly reading: DriftReading }[] } | { readonly status: "unreadable" } {
  let names: string[];
  try {
    names = readdirSync(driftDirOf(stateDir));
  } catch (error: unknown) {
    return errnoCode(error) === "ENOENT" ? { status: "listed", entries: [] } : { status: "unreadable" };
  }
  const sessionIds = names
    .filter((name) => name.endsWith(REPORT_SUFFIX))
    .map((name) => name.slice(0, -REPORT_SUFFIX.length))
    .filter((id) => isSessionId(id))
    .sort();
  return { status: "listed", entries: sessionIds.map((sessionId) => ({ sessionId, reading: readDriftReport(stateDir, sessionId) })) };
}
