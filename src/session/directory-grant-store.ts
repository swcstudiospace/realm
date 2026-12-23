// Directory-grant persistence (Realm for AI Surfaces). One file per session at
// <stateDir>/grants/<sessionId>.json, the directory at mode 0700 and the file at mode 0600,
// written through the atomic replace and outside every workspace root — the break-glass
// store's shape (src/session/break-glass-store.ts), whose lifecycle this feature copies.
// The store only holds records; it never decides anything and it never touches the policy
// file. A file that cannot be parsed is SCHEMA_INVALID, so the caller fails closed instead
// of guessing: an unreadable store widens nothing.

import { closeSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, normalize } from "node:path";
import type { DirectoryGrant, DirectoryGrantLifetime, DirectoryGrantScope } from "../contract/validate.js";
import { isDirectoryGrantId, parseDirectoryGrantScope, parseGrantReason } from "../core/directory-grants.js";
import { makeRealmError } from "../core/errors.js";
import { atomicWriteFile, observeSha256 } from "../fs/atomic-write.js";
import { openCanonical } from "../fs/canonicalize.js";
import { bindRoot } from "../fs/root.js";
import { grantsDirOf, grantsFileOf, isSessionId } from "./paths.js";

const DIRECTORY_MODE = 0o700;
const FILE_SUFFIX = ".json";
const STATE_VERSION = 1;
const STATES: readonly string[] = ["active", "revoked", "expired"];
const RECORD_KEYS: readonly string[] = [
  "id",
  "sessionId",
  "path",
  "dev",
  "ino",
  "scope",
  "lifetime",
  "grantorUid",
  "reason",
  "createdAt",
  "state",
  "revokedAt",
  "revokedByUid",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function integerOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return value;
}

function lifetimeOf(value: unknown): DirectoryGrantLifetime {
  if (!isRecord(value)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const keys = Object.keys(value).sort();
  if (value["kind"] === "session" && keys.length === 1) {
    return { kind: "session" };
  }
  if (value["kind"] === "standing" && keys.length === 1) {
    return { kind: "standing" };
  }
  if (value["kind"] === "ttl" && keys.length === 2 && keys[0] === "expiresAt" && keys[1] === "kind") {
    return { kind: "ttl", expiresAt: integerOf(value["expiresAt"]) };
  }
  throw makeRealmError("SCHEMA_INVALID");
}

function recordOf(value: unknown, sessionId: string): DirectoryGrant {
  if (!isRecord(value) || !Object.keys(value).every((key) => RECORD_KEYS.includes(key))) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const id = value["id"];
  const state = value["state"];
  if (!isDirectoryGrantId(id) || value["sessionId"] !== sessionId || typeof state !== "string" || !STATES.includes(state)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const path = value["path"];
  if (typeof path !== "string" || !isAbsolute(path) || path === "/" || normalize(path) !== path) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const scope: DirectoryGrantScope = parseDirectoryGrantScope(value["scope"]);
  const revoked = value["revokedAt"] !== undefined;
  if ((state === "revoked") !== revoked || (value["revokedByUid"] !== undefined) !== revoked) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return {
    id,
    sessionId,
    path,
    dev: integerOf(value["dev"]),
    ino: integerOf(value["ino"]),
    scope,
    lifetime: lifetimeOf(value["lifetime"]),
    grantorUid: integerOf(value["grantorUid"]),
    reason: parseGrantReason(value["reason"]),
    createdAt: integerOf(value["createdAt"]),
    state: state as DirectoryGrant["state"],
    ...(revoked ? { revokedAt: integerOf(value["revokedAt"]), revokedByUid: integerOf(value["revokedByUid"]) } : {}),
  };
}

function parseState(text: string, sessionId: string): readonly DirectoryGrant[] {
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

export class DirectoryGrantStore {
  readonly stateDir: string;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
  }

  // The session's records in the order they were saved; none when the session has no file.
  load(sessionId: string): readonly DirectoryGrant[] {
    const fileName = basename(grantsFileOf(this.stateDir, sessionId));
    const dir = grantsDirOf(this.stateDir);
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
  save(sessionId: string, records: readonly DirectoryGrant[]): void {
    const fileName = basename(grantsFileOf(this.stateDir, sessionId));
    mkdirSync(grantsDirOf(this.stateDir), { recursive: true, mode: DIRECTORY_MODE });
    const path = join(bindRoot(grantsDirOf(this.stateDir)).realPath, fileName);
    const text = `${JSON.stringify({ version: STATE_VERSION, sessionId, records }, null, 2)}\n`;
    atomicWriteFile(path, text, { expectedPriorSha256: observeSha256(path) });
  }

  // The ids of the sessions that have a file, sorted.
  sessions(): readonly string[] {
    const dir = grantsDirOf(this.stateDir);
    if (!existsSync(dir)) {
      return [];
    }
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(FILE_SUFFIX) && isSessionId(entry.name.slice(0, -FILE_SUFFIX.length)))
      .map((entry) => entry.name.slice(0, -FILE_SUFFIX.length))
      .sort();
  }
}
