// Time-boxed break-glass (Realm 20, E20): the pure rules of a temporary, audited WIDENING of the effective confinement
// (one egress destination or one writable root) that always expires. Pure: no file system, environment, clock or I/O;
// the daemon service (src/daemon/break-glass.ts) owns the store, the timers and the audit lines.
//
// Hard limits, in the order the code enforces them:
//   (a) The base policy file is never edited. A grant is a record in a separate store under the state directory;
//       widenPolicy returns a new Policy value for the daemon's use and writes nothing.
//   (b) The feature is off unless the policy key breakGlass says enabled: true. Off, every request is refused.
//   (c) A grant can only be one of the ceiling's entries (an exact host:port, or a path inside a ceiling path). A
//       request outside the ceiling is refused even when an owner would approve it.
//   (d) A grant's lifetime is capped at maxTtlSeconds, and statusAt derives "active" from the clock at every call, so a
//       grant past its expiry is never applied, whether or not a timer has fired.
//   (e) A request widens nothing. Only an owner approval (a separate control method with no capability mapping) turns
//       a pending request into an active grant.

import { isAbsolute, normalize } from "node:path";
import type { EgressRule, Policy } from "../contract/validate.js";
import { validateEgressAllow } from "../runtime/egress.js";
import { canonicalDigest } from "./canonical-json.js";
import { isPathInside } from "./confinement-graph.js";
import { makeRealmError } from "./errors.js";

const DEFAULT_MAX_TTL_SECONDS = 3600;
const MAX_REQUEST_TTL_SECONDS = 2_592_000;
// A pending request stays approvable for this long; an older one is lapsed and refused.
const REQUEST_VALID_MS = 900_000;
const GRANT_MAX_CHARS = 4096;
const PORT_PATTERN = /^[0-9]{1,5}$/;
const REASON_PATTERN = /^[\x20-\x7E]{1,200}$/;
const REQUEST_ID_PATTERN = /^bg-[0-9a-f]{12}$/;

// The kinds of grant: an egress destination (host:port) or a writable root (an absolute path).
export type BreakGlassKind = "egress" | "path";

// One thing that can be granted, in its canonical form: a lowercase host:port, or an absolute normalised path with no
// trailing slash.
export type BreakGlassGrant =
  | { readonly kind: "egress"; readonly grant: string; readonly rule: EgressRule }
  | { readonly kind: "path"; readonly grant: string };

// The lifecycle of a request: pending (asked, widens nothing), active (approved and not yet past its expiry), expired
// (its time ran out), revoked (withdrawn or denied by the owner) or lapsed (never approved within the request window).
export type BreakGlassStatus = "pending" | "active" | "expired" | "revoked" | "lapsed";

// One request and, once approved, its grant. The stored status is what the last recorded transition said; statusAt
// derives the status that holds now.
export interface BreakGlassRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly kind: BreakGlassKind;
  readonly grant: string;
  readonly reason: string;
  readonly requestedTtlSeconds: number;
  readonly requestedAt: string;
  readonly requestedBy: number;
  readonly status: BreakGlassStatus;
  readonly approvedAt?: string;
  readonly approvedBy?: number;
  // The granted lifetime, never above maxTtlSeconds.
  readonly ttlSeconds?: number;
  readonly expiresAt?: string;
  readonly endedAt?: string;
}

// The break-glass settings of a policy. Disabled (or absent) carries an empty ceiling, so nothing is ever allowed.
export interface BreakGlassConfig {
  readonly enabled: boolean;
  readonly maxTtlSeconds: number;
  readonly ceiling: readonly BreakGlassGrant[];
}

function hasControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

// Parses one grant: an absolute path (it starts with a slash) or a host:port whose host passes the egress seam (an exact
// DNS name or public IPv4 literal; no wildcard, no private range). A malformed text is SCHEMA_INVALID and names nothing.
export function parseBreakGlassGrant(value: unknown): BreakGlassGrant {
  if (typeof value !== "string" || value.length === 0 || value.length > GRANT_MAX_CHARS || hasControlCharacter(value)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (value.startsWith("/")) {
    if (!isAbsolute(value) || value === "/" || value.endsWith("/") || normalize(value) !== value) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return { kind: "path", grant: value };
  }
  const split = value.lastIndexOf(":");
  const portText = value.slice(split + 1);
  if (split <= 0 || !PORT_PATTERN.test(portText)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const [rule] = validateEgressAllow([{ host: value.slice(0, split), port: Number(portText) }]);
  if (rule === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const host = rule.host.toLowerCase();
  return { kind: "egress", grant: `${host}:${String(rule.port)}`, rule: { host, port: rule.port } };
}

// The break-glass settings of a policy. Every ceiling entry is parsed even when the feature is off, so a malformed entry
// refuses the policy load (SCHEMA_INVALID); an off or absent key yields an empty ceiling.
export function breakGlassConfigOf(policy: Policy): BreakGlassConfig {
  const key = policy.breakGlass;
  if (key === undefined) {
    return { enabled: false, maxTtlSeconds: DEFAULT_MAX_TTL_SECONDS, ceiling: [] };
  }
  const ceiling = key.ceiling.map((entry) => parseBreakGlassGrant(entry));
  return { enabled: key.enabled, maxTtlSeconds: key.maxTtlSeconds, ceiling: key.enabled ? ceiling : [] };
}

// True when the grant is one of the ceiling's entries: an exact host:port, or a path equal to or inside a ceiling path.
export function ceilingAllows(config: BreakGlassConfig, grant: BreakGlassGrant): boolean {
  return config.ceiling.some((entry) => {
    if (entry.kind === "egress") {
      return grant.kind === "egress" && entry.grant === grant.grant;
    }
    return grant.kind === "path" && isPathInside(entry.grant, grant.grant);
  });
}

// A requested or approved lifetime: a whole number of seconds from 1 to 30 days (it is capped at maxTtlSeconds later).
export function parseTtlSeconds(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_REQUEST_TTL_SECONDS) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return value;
}

// The lifetime a grant gets: the approver's value, else the requested one, and never more than maxTtlSeconds.
export function grantedTtlSeconds(config: BreakGlassConfig, requested: number, approved: number | undefined): number {
  return Math.min(approved ?? requested, config.maxTtlSeconds);
}

// The reason an operator or agent gives: one line of printable ASCII, at most 200 characters.
export function parseReason(value: unknown): string {
  if (typeof value !== "string" || !REASON_PATTERN.test(value)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return value;
}

// True for the id shape a request gets.
export function isBreakGlassRequestId(value: unknown): value is string {
  return typeof value === "string" && REQUEST_ID_PATTERN.test(value);
}

// The status that holds at nowMs: an active grant past its expiry is expired, and a pending request older than the request
// window is lapsed. Every use of a grant goes through this, so a timer that fires late never lets an expired grant apply.
export function statusAt(record: BreakGlassRecord, nowMs: number): BreakGlassStatus {
  if (record.status === "active") {
    return record.expiresAt !== undefined && Date.parse(record.expiresAt) > nowMs ? "active" : "expired";
  }
  if (record.status === "pending") {
    return Date.parse(record.requestedAt) + REQUEST_VALID_MS > nowMs ? "pending" : "lapsed";
  }
  return record.status;
}

// The records that widen the confinement at nowMs: the active ones, in the order given.
export function liveGrants(records: readonly BreakGlassRecord[], nowMs: number): readonly BreakGlassRecord[] {
  return records.filter((record) => statusAt(record, nowMs) === "active");
}

// The sha256 of one record: the audit lines of its decisions carry it, so the stored history can be checked against them.
export function breakGlassRecordDigest(record: BreakGlassRecord): string {
  return canonicalDigest("realm-break-glass-record", { record });
}

// The egress rules with the live egress grants added. The base rules keep their order; a grant already in the list adds
// nothing. With no live egress grant the result equals the base list, so expiry reverts exactly to the pre-grant rules.
export function widenEgress(rules: readonly EgressRule[], live: readonly BreakGlassRecord[]): readonly EgressRule[] {
  const keys = new Set(rules.map((rule) => `${rule.host.toLowerCase()}:${String(rule.port)}`));
  const widened = [...rules];
  for (const record of live) {
    const grant = parseBreakGlassGrant(record.grant);
    if (grant.kind === "egress" && !keys.has(grant.grant)) {
      keys.add(grant.grant);
      widened.push(grant.rule);
    }
  }
  return widened;
}

// The policy with the live grants added to its egress rules and workspace roots. With none live it returns the same
// value. The policy it was given is not modified, and nothing is written.
export function widenPolicy(policy: Policy, live: readonly BreakGlassRecord[]): Policy {
  if (live.length === 0) {
    return policy;
  }
  const workspaceRoots = [...policy.workspaceRoots];
  for (const record of live) {
    if (record.kind === "path" && !workspaceRoots.includes(record.grant)) {
      workspaceRoots.push(record.grant);
    }
  }
  return { ...policy, egressAllow: widenEgress(policy.egressAllow, live), workspaceRoots };
}
