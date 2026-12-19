// Break-glass request and grant persistence (Realm 20, E20). One file per session at
// <stateDir>/break-glass/<sessionId>.json, the directory at mode 0700 and the file at mode 0600, written through the atomic
// replace and outside every workspace root. The store only holds records; it never decides anything and it never touches
// the policy file. A file that cannot be parsed is SCHEMA_INVALID, so the caller fails closed instead of guessing.

import { closeSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  isBreakGlassRequestId,
  parseBreakGlassGrant,
  parseReason,
  type BreakGlassRecord,
  type BreakGlassStatus,
} from "../core/break-glass.js";
import { makeRealmError } from "../core/errors.js";
import { atomicWriteFile, observeSha256 } from "../fs/atomic-write.js";
import { openCanonical } from "../fs/canonicalize.js";
import { bindRoot } from "../fs/root.js";
import { breakGlassDirOf, breakGlassFileOf, isSessionId } from "./paths.js";

const DIRECTORY_MODE = 0o700;
const FILE_SUFFIX = ".json";
const STATE_VERSION = 1;
const STATUSES: readonly string[] = ["pending", "active", "expired", "revoked", "lapsed"];
const RECORD_KEYS: readonly string[] = [
  "id",
  "sessionId",
  "kind",
  "grant",
  "reason",
  "requestedTtlSeconds",
  "requestedAt",
  "requestedBy",
  "status",
  "approvedAt",
  "approvedBy",
  "ttlSeconds",
  "expiresAt",
  "endedAt",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStatus(value: unknown): value is BreakGlassStatus {
  return typeof value === "string" && STATUSES.includes(value);
}

function integerOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return value;
}

function timeOf(value: unknown): string {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return value;
}

function recordOf(value: unknown, sessionId: string): BreakGlassRecord {
  if (!isRecord(value) || !Object.keys(value).every((key) => RECORD_KEYS.includes(key))) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const id = value["id"];
  const status = value["status"];
  if (!isBreakGlassRequestId(id) || value["sessionId"] !== sessionId || !isStatus(status)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const parsed = parseBreakGlassGrant(value["grant"]);
  if (parsed.kind !== value["kind"] || parsed.grant !== value["grant"]) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const approved = value["approvedAt"] !== undefined;
  if ((status === "active" || status === "expired") && !(approved && value["expiresAt"] !== undefined)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return {
    id,
    sessionId,
    kind: parsed.kind,
    grant: parsed.grant,
    reason: parseReason(value["reason"]),
    requestedTtlSeconds: integerOf(value["requestedTtlSeconds"]),
    requestedAt: timeOf(value["requestedAt"]),
    requestedBy: integerOf(value["requestedBy"]),
    status,
    ...(approved
      ? {
          approvedAt: timeOf(value["approvedAt"]),
          approvedBy: integerOf(value["approvedBy"]),
          ttlSeconds: integerOf(value["ttlSeconds"]),
          ...(value["expiresAt"] === undefined ? {} : { expiresAt: timeOf(value["expiresAt"]) }),
        }
      : {}),
    ...(value["endedAt"] === undefined ? {} : { endedAt: timeOf(value["endedAt"]) }),
  };
}

function parseState(text: string, sessionId: string): readonly BreakGlassRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (
    !isRecord(parsed) ||
    Object.keys(parsed).length !== 3 ||
    parsed["version"] !== STATE_VERSION ||
    parsed["sessionId"] !== sessionId ||
    !Array.isArray(parsed["records"])
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const records: readonly unknown[] = parsed["records"];
  return records.map((record) => recordOf(record, sessionId));
}

export class BreakGlassStore {
  readonly stateDir: string;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
  }

  // The session's records in the order they were saved; none when the session has no file.
  load(sessionId: string): readonly BreakGlassRecord[] {
    const fileName = basename(breakGlassFileOf(this.stateDir, sessionId));
    const dir = breakGlassDirOf(this.stateDir);
    if (!existsSync(dir)) {
      return [];
    }
    const opened = openCanonical(bindRoot(dir), fileName);
    if (opened.status === "absent") {
      return [];
    }
    let text: string;
    try {
      text = readFileSync(opened.fd, "utf8");
    } finally {
      closeSync(opened.fd);
    }
    return parseState(text, sessionId);
  }

  // Replaces the session's records in one atomic write. The directory is created at 0700 and the file at 0600.
  save(sessionId: string, records: readonly BreakGlassRecord[]): void {
    const fileName = basename(breakGlassFileOf(this.stateDir, sessionId));
    mkdirSync(breakGlassDirOf(this.stateDir), { recursive: true, mode: DIRECTORY_MODE });
    const path = join(bindRoot(breakGlassDirOf(this.stateDir)).realPath, fileName);
    const text = `${JSON.stringify({ version: STATE_VERSION, sessionId, records }, null, 2)}\n`;
    atomicWriteFile(path, text, { expectedPriorSha256: observeSha256(path) });
  }

  // The ids of the sessions that have a file, sorted.
  sessions(): readonly string[] {
    const dir = breakGlassDirOf(this.stateDir);
    if (!existsSync(dir)) {
      return [];
    }
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(FILE_SUFFIX) && isSessionId(entry.name.slice(0, -FILE_SUFFIX.length)))
      .map((entry) => entry.name.slice(0, -FILE_SUFFIX.length))
      .sort();
  }
}
