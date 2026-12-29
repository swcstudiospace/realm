// Directory-grant persistence (Realm for AI Surfaces). One file per session at
// <stateDir>/grants/<sessionId>.json, the directory at mode 0700 and the file at mode 0600,
// written through the atomic replace and outside every workspace root — the break-glass
// store's shape (src/session/break-glass-store.ts), whose lifecycle this feature copies.
// The store only holds records; it never decides anything and it never touches the policy
// file. A file that cannot be parsed is SCHEMA_INVALID, so the caller fails closed instead
// of guessing: an unreadable store widens nothing.

import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, resolve } from "node:path";
import type { DirectoryGrant, DirectoryGrantLifetime, DirectoryGrantScope } from "../contract/validate.js";
import { isDirectoryGrantId, parseDirectoryGrantScope, parseGrantReason, resolveEffectiveGrants } from "../core/directory-grants.js";
import { makeRealmError } from "../core/errors.js";
import { atomicWriteFile, observeSha256 } from "../fs/atomic-write.js";
import { openCanonical } from "../fs/canonicalize.js";
import { bindRoot, PinnedRoot, verifyPinnedAt } from "../fs/root.js";
import { grantsDirOf, grantsFileOf, isSessionId } from "./paths.js";

// Where per-user services and the container engines listen.
const HOST_SOCKET_DIRS: readonly string[] = ["/run/user", "/run/podman"];

// The never-grantable lattice every enforcement checks (core/directory-grants.ts (d)):
// the daemon state directory (which already contains the muse-ssh-active marker dir,
// named explicitly because Landlock treats it as the one writable stateDir subtree),
// the caller-named extras (policy file, control socket, sandbox state/secret roots),
// the host's service sockets (a sandbox could connect to one through even a read-only mount),
// and the home-derived Muse config, agent state and agent bin directories — the same
// derivations the Landlock builder protects for a confined session. A grant overlapping
// any member, in either direction, widens nothing, even for the owner. A grant's path is a
// real path, so each member is listed by its real path too (withRealPaths).
export function neverGrantablePaths(
  stateDir: string,
  extra: readonly string[] = [],
  home: string = homedir(),
  xdgConfigHome?: string,
): readonly string[] {
  const paths = [stateDir, join(stateDir, "hosts", "muse-ssh-active"), ...HOST_SOCKET_DIRS, ...extra];
  if (home.startsWith("/")) {
    paths.push(
      xdgConfigHome !== undefined && xdgConfigHome.startsWith("/") ? join(xdgConfigHome, "muse") : join(home, ".config", "muse"),
      join(home, ".local", "share", "muse"),
      join(home, ".local", "bin"),
    );
  }
  return withRealPaths(paths);
}

// The links followed for a path that realpath cannot resolve: the kernel's own limit (MAXSYMLINKS).
const MAX_LINKS = 40;

// Each path as given and by its real path, once. A protected path reached through a symlinked ancestor overlaps a grant
// only by its real path. A link can appear after the daemon starts, so an enforcement calls this at each use.
export function withRealPaths(paths: readonly string[]): readonly string[] {
  return [...new Set(paths.flatMap((path) => [path, realPathOfNearest(path, MAX_LINKS)]))];
}

// The real path, or where the path would lead once created: the real path of its longest existing ancestor with the missing
// names appended, following a dangling link to its target.
function realPathOfNearest(path: string, links: number): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    if (parent === path) {
      return path;
    }
    const realParent = realPathOfNearest(parent, links);
    const target = links > 0 ? linkTargetOf(path) : undefined;
    return target === undefined ? join(realParent, basename(path)) : realPathOfNearest(resolve(realParent, target), links - 1);
  }
}

function linkTargetOf(path: string): string | undefined {
  try {
    return readlinkSync(path);
  } catch {
    // Absent, or not a link.
    return undefined;
  }
}

// The effective grants of a session with the pin re-verified at this use: a grant whose
// directory no longer pins to the device/inode recorded at grant time (a directory
// swapped into its path after the grant) is excluded — folded into `deduped`, never
// substituted — and a grant in the never-grantable lattice is excluded the same way by
// resolveEffectiveGrants' protected check. This is the one derivation the sandbox mount
// path (create, execution binding, lifecycle verifier) consumes, so all three agree.
export function pinnedEffectiveGrants(
  records: readonly DirectoryGrant[],
  workspaceRoot: string,
  nowMs: number,
  protectedPaths: readonly string[] = [],
): { readonly grants: readonly DirectoryGrant[]; readonly deduped: readonly string[] } {
  const resolved = resolveEffectiveGrants(records, workspaceRoot, nowMs, protectedPaths);
  const deduped = [...resolved.deduped];
  const grants = resolved.grants.filter((grant) => {
    try {
      verifyPinnedAt(new PinnedRoot(grant.path, grant.dev, grant.ino), grant.path);
      return true;
    } catch {
      deduped.push(grant.id);
      return false;
    }
  });
  return { grants, deduped };
}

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
  // A session lifetime without an instant parses, and is expired (core grantStatusAt).
  if (value["kind"] === "session" && keys.length === 1) {
    return { kind: "session" };
  }
  if (value["kind"] === "session" && keys.length === 2 && keys[0] === "expiresAt" && keys[1] === "kind") {
    return { kind: "session", expiresAt: integerOf(value["expiresAt"]) };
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

// The owner key proves that a grant or revoke frame comes from a process that can read the
// state directory. A sandbox cannot. A confined muse-ssh session can: Landlock's write-deny
// rules grant read-only "/", so the key is not secret from it. It cannot reach the daemon
// socket unless the policy sets allowUnrestrictedUnixSockets, and then the daemon refuses
// every add and revoke (src/daemon/directory-grants.ts). <stateDir>/grants/owner.key, mode 0600; the
// daemon creates it once at start.
const OWNER_KEY_FILE = "owner.key";
const OWNER_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function ensureGrantOwnerKey(stateDir: string): void {
  // Missing ancestors keep the default mode (P6-D3); only the state and grants directories are private.
  mkdirSync(dirname(stateDir), { recursive: true });
  mkdirSync(grantsDirOf(stateDir), { recursive: true, mode: DIRECTORY_MODE });
  try {
    writeFileSync(join(grantsDirOf(stateDir), OWNER_KEY_FILE), randomBytes(32).toString("base64url"), { flag: "wx", mode: 0o600 });
  } catch (error: unknown) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
      throw error;
    }
  }
}

export function readGrantOwnerKey(stateDir: string): string {
  const key = readFileSync(join(grantsDirOf(stateDir), OWNER_KEY_FILE), "utf8");
  if (!OWNER_KEY_PATTERN.test(key)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return key;
}

// Under allowUnrestrictedUnixSockets a confined muse-ssh session can dial the daemon and read the owner key, but its
// write rules keep it out of the state directory. A file made there is therefore proof that the caller is not confined.
const PROOF_ID_PATTERN = /^[0-9a-f]{32}$/;

function ownerProofPath(stateDir: string, id: string): string {
  return join(grantsDirOf(stateDir), `proof-${id}`);
}

export function writeOwnerProof(stateDir: string): string {
  const id = randomBytes(16).toString("hex");
  writeFileSync(ownerProofPath(stateDir, id), "", { flag: "wx", mode: 0o600 });
  return id;
}

// Single use: true when the named proof was there, and it is gone afterwards.
export function consumeOwnerProof(stateDir: string, id: unknown): boolean {
  if (typeof id !== "string" || !PROOF_ID_PATTERN.test(id)) {
    return false;
  }
  try {
    unlinkSync(ownerProofPath(stateDir, id));
    return true;
  } catch {
    return false;
  }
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
