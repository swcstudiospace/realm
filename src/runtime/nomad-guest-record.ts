// Per-session guest identity record for the Nomad/Kata backend (v19.0, FAB-12..14, FAB-16).
// A Nomad guest is not a local AgentOS runner child, so runner-record.ts holds no record for
// it. The binding-receipt authority (src/cli/receipt-authority.ts) still needs a per-life
// binding instance: the running allocation id changes on a down and up, a reap, a recreate or
// a job restart, and it is persisted here while the allocation is the session's active guest.
//
// File shape: <stateDir>/nomad-guests/<sessionId>.json, mode 0600 under a 0700 directory,
// written atomically. A missing, malformed or unreadable record is null (fail closed).
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeRealmError } from "../core/errors.js";
import { atomicWriteFile, observeSha256 } from "../fs/atomic-write.js";
import { bindRoot } from "../fs/root.js";
import { isSessionId } from "../session/paths.js";

const RECORD_SCHEMA = 1;
const DIRECTORY = "nomad-guests";
const RECORD_SUFFIX = ".json";
const JOB_ID_PATTERN = /^realm-[0-9a-f]{24}$/;
const ALLOCATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export interface NomadGuestRecord {
  readonly schema: typeof RECORD_SCHEMA;
  readonly jobId: string;
  readonly allocationId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireInputs(sessionId: string, jobId?: string, allocationId?: string): void {
  if (!isSessionId(sessionId)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (jobId !== undefined && !JOB_ID_PATTERN.test(jobId)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (allocationId !== undefined && !ALLOCATION_ID_PATTERN.test(allocationId)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
}

function recordFileName(sessionId: string): string {
  requireInputs(sessionId);
  return `${sessionId}${RECORD_SUFFIX}`;
}

function recordPath(stateDir: string, sessionId: string): string {
  return join(bindRoot(stateDir).realPath, DIRECTORY, recordFileName(sessionId));
}

function parseRecord(text: string): NomadGuestRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) {
    return null;
  }
  const { schema, jobId, allocationId } = value;
  if (
    schema !== RECORD_SCHEMA ||
    typeof jobId !== "string" ||
    !JOB_ID_PATTERN.test(jobId) ||
    typeof allocationId !== "string" ||
    !ALLOCATION_ID_PATTERN.test(allocationId)
  ) {
    return null;
  }
  return { schema: RECORD_SCHEMA, jobId, allocationId };
}

// Writes the identity of the session's running guest allocation atomically. A failed write
// throws and the caller refuses the start.
export function writeNomadGuestRecord(
  stateDir: string,
  sessionId: string,
  jobId: string,
  allocationId: string,
): void {
  requireInputs(sessionId, jobId, allocationId);
  const root = bindRoot(stateDir).realPath;
  const directory = join(root, DIRECTORY);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = join(directory, recordFileName(sessionId));
  const record: NomadGuestRecord = { schema: RECORD_SCHEMA, jobId, allocationId };
  atomicWriteFile(target, `${JSON.stringify(record)}\n`, { expectedPriorSha256: observeSha256(target) });
}

// The record of one session's guest allocation, or null when absent, unreadable or malformed.
export function readNomadGuestRecord(stateDir: string, sessionId: string): NomadGuestRecord | null {
  if (!isSessionId(sessionId)) {
    return null;
  }
  let text: string;
  try {
    text = readFileSync(recordPath(stateDir, sessionId), "utf8");
  } catch {
    return null;
  }
  return parseRecord(text);
}

// Removes one session's guest identity (after a stop or destroy). Missing files are ignored.
export function removeNomadGuestRecord(stateDir: string, sessionId: string): void {
  requireInputs(sessionId);
  rmSync(recordPath(stateDir, sessionId), { force: true });
}

// Clears every guest identity after the startup reap purged every managed job.
export function clearNomadGuestRecords(stateDir: string): void {
  const root = bindRoot(stateDir).realPath;
  rmSync(join(root, DIRECTORY), { recursive: true, force: true });
}

// The immutable epoch of one guest allocation for the binding-receipt contract.
export function nomadGuestEpochOf(record: NomadGuestRecord): string {
  return createHash("sha256")
    .update(`realm-nomad-guest-epoch\n${record.jobId}\n${record.allocationId}`, "utf8")
    .digest("hex");
}
