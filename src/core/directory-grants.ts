// Directory grants (Realm for AI Surfaces): the pure rules of an owner-granted additional
// directory for one session — the cross-repo access a project-directory sandbox cannot
// otherwise reach. Pure: no file system, environment, clock or I/O; the daemon service
// (src/daemon/directory-grants.ts) owns the store, the timers and the audit lines, and the
// store (src/session/directory-grant-store.ts) owns the bytes.
//
// The shape follows break-glass (src/core/break-glass.ts), whose lifecycle this copies, with
// the differences the design of record names:
//   (a) A grant here is created BY the owner action itself (realm grant-dir add, a local CLI
//       with no session-side caller). There is no request/approve split in v1: the CLI is the
//       approval, and the grantor uid is recorded on the record.
//   (b) The granted thing is one directory, pinned by device and inode at grant time and
//       re-verified at every use, so a directory swapped after the grant is never the
//       directory that was granted.
//   (c) One scope field drives all three enforcements: the Landlock ruleset of a confined
//       session, the sandbox mount options and OpenShell policy document, and the daemon
//       tool router. Nothing downstream re-derives scope from anything else.
//   (d) The never-grantable set is not policy-tunable: it is the protected lattice the
//       confinement rules already refuse (state dir, secret root, muse config dir, control
//       and broker sockets, agent bin/state dirs, the muse-ssh-active dir, and the primary
//       root itself). A grant inside it, or containing any member of it, refuses at grant
//       time even for the owner.
//   (e) Status is derived from the clock at every use (statusAt), so an expired grant never
//       applies whether or not its timer has fired, and a daemon restart cannot resurrect
//       one. Every lifetime but standing carries an instant.
//   (f) Active grants never overlap: an overlapping path is refused at grant time, and a
//       stored overlap resolves to the narrower scope for every grant in it.

import { isAbsolute, normalize } from "node:path";
import type { DirectoryGrant, DirectoryGrantCeilingPolicy, DirectoryGrantLifetime, DirectoryGrantScope, Policy } from "../contract/validate.js";
import { canonicalDigest } from "./canonical-json.js";
import { isPathInside } from "./confinement-graph.js";
import { makeRealmError } from "./errors.js";
import { parseReason } from "./break-glass.js";

// The design defaults of the ceiling, applied when the policy names no directoryGrantCeiling
// key: at most four grants on one session, standing grants only where policy names them, and
// a TTL of at most one day.
const DEFAULT_DIRECTORY_GRANT_CEILING: DirectoryGrantCeilingPolicy = Object.freeze({
  maxGrantsPerSession: 4,
  standingAllowed: false,
  maxTtlSeconds: 86_400,
});

const GRANT_ID_PATTERN = /^dg-[0-9a-f]{12}$/;
const MAX_TTL_SECONDS = 2_592_000;

// The ceiling a policy sets on directory grants. Absent, the design defaults apply. A value
// outside the schema's bounds refuses the policy load (SCHEMA_INVALID), as a malformed
// break-glass ceiling does: the reader runs at load even though granting is an owner action.
export function directoryGrantCeilingOf(policy: Policy): DirectoryGrantCeilingPolicy {
  const key = policy.directoryGrantCeiling;
  if (key === undefined) {
    return DEFAULT_DIRECTORY_GRANT_CEILING;
  }
  if (
    !Number.isInteger(key.maxGrantsPerSession) ||
    key.maxGrantsPerSession < 1 ||
    key.maxGrantsPerSession > 16 ||
    typeof key.standingAllowed !== "boolean" ||
    !Number.isInteger(key.maxTtlSeconds) ||
    key.maxTtlSeconds < 1 ||
    key.maxTtlSeconds > MAX_TTL_SECONDS
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return key;
}

// True for the id shape a grant gets.
export function isDirectoryGrantId(value: unknown): value is string {
  return typeof value === "string" && GRANT_ID_PATTERN.test(value);
}

// The routing prefix head of one grant: the first eight characters of its id, as the
// tool router's grants/<id8>/ prefix and the sandbox mount destination both name it.
export function grantIdPrefix(id: string): string {
  return id.slice(0, 8);
}

// A scope: exactly the two values. Anything else is SCHEMA_INVALID.
export function parseDirectoryGrantScope(value: unknown): DirectoryGrantScope {
  if (value === "read-only" || value === "read-write") {
    return value;
  }
  throw makeRealmError("SCHEMA_INVALID");
}

// The reason the owner gives: the break-glass rule, one line of printable ASCII.
export function parseGrantReason(value: unknown): string {
  return parseReason(value);
}

// A requested TTL in seconds: a whole number from 1 to the ceiling's maximum. Above the
// ceiling it refuses (POLICY_DENIED) rather than silently clamping, so the lifetime on the
// record is always the lifetime the owner asked for.
export function parseGrantTtlSeconds(value: unknown, ceiling: DirectoryGrantCeilingPolicy): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (value > ceiling.maxTtlSeconds) {
    throw makeRealmError("POLICY_DENIED");
  }
  return value;
}

// True when two absolute paths overlap: either is the other or lies inside it. Segment-safe
// (isPathInside compares path segments, never string prefixes).
function pathsOverlap(a: string, b: string): boolean {
  return isPathInside(a, b) || isPathInside(b, a);
}

// True when a path overlaps any protected path in either direction. The enforcement-side
// form of the grant-time lattice check (F-2): a stored record that overlaps the
// never-grantable set — however it was written — widens nothing at any enforcement.
export function overlapsProtectedPath(path: string, protectedPaths: readonly string[]): boolean {
  return protectedPaths.some((protectedPath) => pathsOverlap(path, protectedPath));
}

// The status that holds at nowMs. A stored "active" grant whose TTL or session instant has
// passed, or a session grant that carries none, is expired; revoked is terminal.
export function grantStatusAt(record: DirectoryGrant, nowMs: number): DirectoryGrant["state"] {
  const { lifetime } = record;
  if (record.state === "active" && lifetime.kind !== "standing" && (lifetime.expiresAt === undefined || lifetime.expiresAt <= nowMs)) {
    return "expired";
  }
  return record.state;
}

// The grants of one session that widen anything at nowMs, in the order given.
export function activeDirectoryGrants(records: readonly DirectoryGrant[], nowMs: number): readonly DirectoryGrant[] {
  return records.filter((record) => grantStatusAt(record, nowMs) === "active");
}

// The sha256 of one record: the audit lines of its transitions carry it, so the stored
// history can be checked against them.
export function directoryGrantDigest(record: DirectoryGrant): string {
  return canonicalDigest("realm-directory-grant-record", { record });
}

// Where a candidate path stands against the workspace root and the protected lattice:
//   "inside-root"  — the path is the root or inside it; the grant widens nothing and the
//                    confinement rules dedupe it at build time.
//   "contains-root" — the path is a proper ancestor of the root; refused.
//   "protected"    — the path overlaps a protected path in either direction; refused.
//   "ok"           — an ordinary additional directory.
export type GrantPathClass = "inside-root" | "contains-root" | "protected" | "ok";

// Classifies one candidate path against the workspace root and the protected lattice,
// returning the GrantPathClass the grant-time checks and the confinement build both read.
export function classifyGrantPath(path: string, workspaceRoot: string, protectedPaths: readonly string[]): GrantPathClass {
  if (isPathInside(workspaceRoot, path)) {
    return "inside-root";
  }
  if (isPathInside(path, workspaceRoot)) {
    return "contains-root";
  }
  for (const protectedPath of protectedPaths) {
    if (pathsOverlap(path, protectedPath)) {
      return "protected";
    }
  }
  return "ok";
}

// The grant-time checks that are pure: shape, ceiling, the protected lattice and the
// overlap rule. The caller canonicalizes the path and pins it first (a path that is not a
// canonical absolute directory never reaches here), and the daemon service runs this before
// any store write, so a refusal here grants nothing. `existing` is the session's stored
// records; `nowMs` is the caller's clock.
export function assertGrantable(input: {
  readonly path: string;
  readonly workspaceRoot: string;
  readonly protectedPaths: readonly string[];
  readonly ceiling: DirectoryGrantCeilingPolicy;
  readonly lifetime: DirectoryGrantLifetime;
  readonly existing: readonly DirectoryGrant[];
  readonly nowMs: number;
}): void {
  const { path, workspaceRoot, protectedPaths, ceiling, lifetime, existing, nowMs } = input;
  if (!isAbsolute(path) || path === "/" || normalize(path) !== path) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (lifetime.kind === "standing" && !ceiling.standingAllowed) {
    throw makeRealmError("POLICY_DENIED");
  }
  if (
    lifetime.kind !== "standing" &&
    (lifetime.expiresAt === undefined || lifetime.expiresAt <= nowMs || lifetime.expiresAt - nowMs > ceiling.maxTtlSeconds * 1000)
  ) {
    throw makeRealmError("POLICY_DENIED");
  }
  const pathClass = classifyGrantPath(path, workspaceRoot, protectedPaths);
  if (pathClass === "contains-root" || pathClass === "protected") {
    throw makeRealmError("POLICY_DENIED");
  }
  const active = activeDirectoryGrants(existing, nowMs);
  if (active.some((record) => pathsOverlap(record.path, path))) {
    // No two active grants overlap (same directory, inside or containing): Landlock unions
    // rules and an outer bind mount contains the inner directory, so a narrower scope
    // inside a wider grant would not hold. Revoke first.
    throw makeRealmError("POLICY_DENIED");
  }
  if (active.length >= ceiling.maxGrantsPerSession) {
    throw makeRealmError("POLICY_DENIED");
  }
}

// The scope two overlapping grants compose to: the narrower one. Read-only wins, always —
// composition fails narrow, never wide.
export function intersectionScope(a: DirectoryGrantScope, b: DirectoryGrantScope): DirectoryGrantScope {
  return a === "read-only" || b === "read-only" ? "read-only" : "read-write";
}

// Stored grants that overlap (grant time refuses it, so only a record written otherwise can)
// all take the intersection scope: if any grant under one outermost directory is read-only,
// every grant under it is, so no enforcement's union of rules or mounts widens any of them.
export function narrowOverlappingGrants(grants: readonly DirectoryGrant[]): readonly DirectoryGrant[] {
  const readOnlyTrees = grants
    .filter((top) => !grants.some((other) => other.path !== top.path && isPathInside(other.path, top.path)))
    .filter((top) => grants.some((grant) => grant.scope === "read-only" && isPathInside(top.path, grant.path)));
  return grants.map((grant) =>
    grant.scope === "read-write" && readOnlyTrees.some((top) => isPathInside(top.path, grant.path))
      ? { ...grant, scope: "read-only" }
      : grant,
  );
}

// The grants as one enforcement consumes them: same-path records collapse to one entry,
// overlapping ones take the intersection scope, and a grant inside the workspace root drops
// out (deduped — it widens nothing). The result is sorted by path so every consumer renders
// the same set.
export function resolveEffectiveGrants(
  records: readonly DirectoryGrant[],
  workspaceRoot: string,
  nowMs: number,
  protectedPaths: readonly string[] = [],
): { readonly grants: readonly DirectoryGrant[]; readonly deduped: readonly string[] } {
  const deduped: string[] = [];
  const byPath = new Map<string, DirectoryGrant>();
  for (const record of activeDirectoryGrants(records, nowMs)) {
    if (isPathInside(workspaceRoot, record.path)) {
      deduped.push(record.id);
      continue;
    }
    // A stored record inside the never-grantable lattice, or containing the workspace
    // root, widens nothing at this enforcement either (grant-time refusal is the first
    // line, this is the stored-record line): it folds into `deduped` like a grant
    // inside the root, so its id stays on the audit record of what was not applied.
    const pathClass = classifyGrantPath(record.path, workspaceRoot, protectedPaths);
    if (pathClass === "protected" || pathClass === "contains-root") {
      deduped.push(record.id);
      continue;
    }
    const prior = byPath.get(record.path);
    if (prior === undefined) {
      byPath.set(record.path, record);
      continue;
    }
    // Same-path collapse (two standing records re-attaching to a later session): the
    // folded record's id is reported in `deduped`, so no grant id vanishes from the
    // consumers' audit record of what was folded in.
    deduped.push(record.id);
    byPath.set(record.path, { ...prior, scope: intersectionScope(prior.scope, record.scope) });
  }
  const grants = [...narrowOverlappingGrants([...byPath.values()])];
  grants.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { grants, deduped };
}
