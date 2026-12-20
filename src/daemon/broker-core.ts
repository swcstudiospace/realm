// The one host-side broker of everything a sandbox needs that carries a secret or a host-side outbound capability (Realm 20,
// E9). It answers one request from a session's own sandbox: a capability id, a host and a path. Git credentials (the Phase
// 106 broker, src/daemon/git-broker.ts, is now a thin front of this module) and file-held tokens such as a package registry
// token go through the same decision, the same rate windows and the same audit pair.
//
// It is not a tool: no MCP, ACP or Omp surface lists it and no capability token reaches it. Its caller is the per-session
// relay (git-broker-relay.ts) that carries the in-sandbox helper's requests over the pipes of an `openshell sandbox exec`
// child. What it declares and how it has decided is readable, secrets excluded, through describe() (the `broker` control
// method and `realm broker list`).
//
// Every request is decided in this order, and each refusal is a catalogue code with no text:
//   1. the session-wide guard window, so a looping process cannot turn the host into a token oracle however many
//      capabilities it names;
//   2. the shape of the request: exactly host and path, and optionally a capability id; an https host and a safe path;
//   3. for a declared capability, the path in that capability's form (a repository for git, an absolute path for a file
//      token) and whether its own rate window has room;
//   4. one admission audit line (capability, host and path only), so a failed audit write refuses before any resolution;
//   5. the capability being declared, the session being active, the host allowlist, the path allowlist;
//   6. the capability's rate window is charged, and only now: a request refused at step 5 (an undeclared host or path, an
//      inactive session) used a decision but no credential, so it cannot burn the capability's budget; then the resolver,
//      which returns a credential this module hands back and keeps nowhere.
// The rate windows are measured on a monotonic clock (monotonicMs), never the wall clock: a clock step back would otherwise
// keep future-dated entries in a window until the clock caught up, and a step forward would erase it. The wall clock (nowMs)
// is only the instant a grant's advertised expiry is stated in.
// The result audit line carries the outcome only. A credential never reaches a log, an audit line, an error or a file: the
// broker holds it in a local variable between the resolver and the caller. A request that names no capability addresses the
// legacy capability "git", so the in-image helper that predates the capability member is unchanged.

import { appendAudit, type AuditEntryInput } from "../audit/log.js";
import {
  CAPABILITY_ID_PATTERN,
  HOST_PATTERN,
  LEGACY_GIT_CAPABILITY_ID,
  isGenericRequestPath,
  normalizeRequestPath,
  pathAllowed,
  type BrokeredCapability,
} from "../core/broker-registry.js";
import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import type { State } from "../core/states.js";
import { newCorrelationId } from "../observe/ids.js";

// The audit tool name of the legacy git capability (unchanged since Phase 106), of every other declared capability
// (`broker.<id>`), and of a request that names a capability that is not declared.
const GIT_AUDIT_TOOL = "git.credential";
const UNDECLARED_AUDIT_TOOL = "broker.undeclared";

// Requests allowed per window across every capability of a session. A capability's own window (its policy rate) bounds it
// further; this one bounds a process that names many capabilities, or none that exists.
const GUARD_REQUESTS = 120;
const GUARD_WINDOW_MS = 60_000;

// Every brokered credential is for an https request, so the connection class a request names is host:443.
const HTTPS_PORT = 443;

// What a resolver returns, and what a grant carries.
export interface BrokerCredential {
  readonly username: string;
  readonly password: string;
}

// A grant: the credential and the wall-clock instant (ms since the epoch) after which the consumer must discard it.
export interface BrokerGrant extends BrokerCredential {
  readonly expiresAtMs: number;
}

// Resolves a credential on the host for one declared capability, an allowlisted host and a normalised path. It rejects when
// none is available, and bounds its own work (the git source by a timeout, the file source by a non-blocking pinned read).
export type BrokerResolver = (capability: BrokeredCapability, host: string, path: string) => Promise<BrokerCredential>;

// One declared capability as describe() reports it: the allowlists and the counts, never a credential, a token file path
// or a user name.
export interface BrokerCapabilityStatus {
  readonly id: string;
  readonly kind: string;
  readonly source: string;
  readonly hosts: readonly string[];
  readonly paths: readonly string[];
  readonly ttlSeconds: number;
  readonly rate: { readonly requests: number; readonly windowSeconds: number };
  readonly granted: number;
  readonly refused: number;
  // "ok" or the refusal code of the capability's latest decision; null before its first.
  readonly lastOutcome: string | null;
}

interface BrokerStatus {
  readonly capabilities: readonly BrokerCapabilityStatus[];
  // Requests refused before a declared capability was identified: the guard window, a malformed request, or a capability
  // that is not declared.
  readonly unattributedRefused: number;
}

// What a daemon with no broker answers.
export const EMPTY_BROKER_STATUS: BrokerStatus = Object.freeze({ capabilities: [], unattributedRefused: 0 });

export interface BrokerOptions {
  readonly sessionId: string;
  readonly stateDir: string;
  readonly capabilities: readonly BrokeredCapability[];
  readonly readState: () => State;
  readonly resolve: BrokerResolver;
  readonly nowMs: () => number;
  // The monotonic clock (ms) the rate windows are measured on. Absent, performance.now(); a test passes its own.
  readonly monotonicMs?: () => number;
  // The egress admission of the session's current confinement phase (Realm 20, E10): called with the https destination
  // (host, 443) after the host and path allowlists. It throws EGRESS_DENIED when the phase's contract does not name that
  // connection class, and no credential is resolved. Absent, no phase contract applies.
  readonly admitEgress?: (host: string, port: number) => void;
  // The broker selection of the session's current confinement phase (Realm 20, FF-C-5): called with the declared capability's id
  // after the host and path allowlists and before the egress check. It throws POLICY_DENIED when the phase lists brokers and this
  // id is not one of them, and no credential is resolved. Absent, no phase scopes brokers.
  readonly admitCapability?: (capabilityId: string) => void;
  // Refuses (throws) while the session is fenced (Realm 20 E5): a wedge-fenced session answers no credential. Absent,
  // nothing is checked.
  readonly fenceGate?: () => void;
  // The audit writer. Production uses appendAudit; a test passes a recording or failing function.
  readonly audit?: (stateDir: string, input: AuditEntryInput) => void;
}

export interface Broker {
  // Decides one raw request, exactly { host, path } as git reports them (credential.useHttpPath) or { capability, host,
  // path }, and resolves a grant, or rejects with a RealmError whose code is the refusal.
  request(raw: unknown): Promise<BrokerGrant>;
  // The declared capabilities and the decision counts. No secret.
  describe(): BrokerStatus;
}

// What the relay drives: one raw frame in, the answer object out (a grant, or with the ticket layer, src/daemon/broker-tickets.ts,
// a ticket), or a rejection with a RealmError. A Broker is one; so is the ticket broker that wraps it.
export interface BrokerRequester {
  request(raw: unknown): Promise<object>;
}

interface ParsedRequest {
  readonly capabilityId: string;
  readonly host: string;
  readonly path: string;
}

// The request as an object with host and path strings and, optionally, a capability id, or undefined.
function requestOf(raw: unknown): ParsedRequest | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const keys = Object.keys(raw);
  if (!keys.includes("host") || !keys.includes("path") || !keys.every((key) => key === "host" || key === "path" || key === "capability")) {
    return undefined;
  }
  const host: unknown = Reflect.getOwnPropertyDescriptor(raw, "host")?.value;
  const path: unknown = Reflect.getOwnPropertyDescriptor(raw, "path")?.value;
  if (typeof host !== "string" || typeof path !== "string") {
    return undefined;
  }
  let capabilityId = LEGACY_GIT_CAPABILITY_ID;
  if (keys.includes("capability")) {
    const named: unknown = Reflect.getOwnPropertyDescriptor(raw, "capability")?.value;
    if (typeof named !== "string" || !CAPABILITY_ID_PATTERN.test(named)) {
      return undefined;
    }
    capabilityId = named;
  }
  return { capabilityId, host, path };
}

function refusalCode(error: unknown): ErrorCode {
  if (error instanceof RealmError) {
    return error.code;
  }
  return "POLICY_DENIED";
}

// A sliding window: true, and the instant recorded, while fewer than limit instants lie within the last windowMs.
function withinWindow(recent: number[], at: number, limit: number, windowMs: number): boolean {
  while (recent.length > 0 && at - (recent[0] ?? at) >= windowMs) {
    recent.shift();
  }
  if (recent.length >= limit) {
    return false;
  }
  recent.push(at);
  return true;
}

// True while fewer than limit instants lie within the last windowMs; prunes the expired ones and records nothing.
function windowHasRoom(recent: number[], at: number, limit: number, windowMs: number): boolean {
  while (recent.length > 0 && at - (recent[0] ?? at) >= windowMs) {
    recent.shift();
  }
  return recent.length < limit;
}

function auditToolOf(capabilityId: string, declared: boolean): string {
  if (capabilityId === LEGACY_GIT_CAPABILITY_ID) {
    return GIT_AUDIT_TOOL;
  }
  return declared ? `broker.${capabilityId}` : UNDECLARED_AUDIT_TOOL;
}

interface Tally {
  granted: number;
  refused: number;
  lastOutcome: string | null;
}

export function createBroker(options: BrokerOptions): Broker {
  const { sessionId, stateDir, capabilities, readState, resolve, nowMs } = options;
  const monotonicMs = options.monotonicMs ?? ((): number => performance.now());
  const audit = options.audit ?? appendAudit;
  const byId = new Map<string, BrokeredCapability>(capabilities.map((capability) => [capability.id, capability]));
  const guard: number[] = [];
  const windows = new Map<string, number[]>();
  const tallies = new Map<string, Tally>(capabilities.map((capability) => [capability.id, { granted: 0, refused: 0, lastOutcome: null }]));
  let unattributedRefused = 0;

  // Counts one decision. A decision with no declared capability is unattributed.
  const record = (capabilityId: string | undefined, outcome: string): void => {
    const tally = capabilityId === undefined ? undefined : tallies.get(capabilityId);
    if (tally === undefined) {
      unattributedRefused += 1;
      return;
    }
    tally.lastOutcome = outcome;
    if (outcome === "ok") {
      tally.granted += 1;
    } else {
      tally.refused += 1;
    }
  };

  // Counts a refusal and returns it, to be thrown by the caller. A cause code the error carries survives.
  const refuse = (capabilityId: string | undefined, error: RealmError): RealmError => {
    record(capabilityId, error.code);
    return error;
  };

  const write = (input: AuditEntryInput): void => {
    try {
      audit(stateDir, input);
    } catch (error: unknown) {
      throw error instanceof RealmError ? error : makeRealmError("AUDIT_WRITE_FAILED");
    }
  };

  return {
    async request(raw: unknown): Promise<BrokerGrant> {
      if (!withinWindow(guard, monotonicMs(), GUARD_REQUESTS, GUARD_WINDOW_MS)) {
        throw refuse(undefined, makeRealmError("POLICY_DENIED"));
      }
      const parsed = requestOf(raw);
      const host = parsed?.host.toLowerCase();
      if (parsed === undefined || host === undefined || !HOST_PATTERN.test(host) || !isGenericRequestPath(parsed.path)) {
        throw refuse(undefined, makeRealmError("SCHEMA_INVALID"));
      }
      const capability = byId.get(parsed.capabilityId);
      let path = parsed.path;
      if (capability !== undefined) {
        const normalized = normalizeRequestPath(capability.kind, parsed.path);
        if (normalized === undefined) {
          throw refuse(capability.id, makeRealmError("SCHEMA_INVALID"));
        }
        const recent = windows.get(capability.id) ?? [];
        windows.set(capability.id, recent);
        if (!windowHasRoom(recent, monotonicMs(), capability.rate.requests, capability.rate.windowMs)) {
          throw refuse(capability.id, makeRealmError("POLICY_DENIED"));
        }
        path = normalized;
      }
      const correlationId = newCorrelationId();
      const base = {
        sessionId,
        tool: auditToolOf(parsed.capabilityId, capability !== undefined),
        path: `${host}/${path.replace(/^\//, "")}`,
        correlationId,
      } as const;
      write({ ...base, phase: "admission", outcome: "ok" });
      let grant: BrokerGrant;
      try {
        if (capability === undefined) {
          throw makeRealmError("POLICY_DENIED");
        }
        if (readState() !== "active") {
          throw makeRealmError("REALM_NOT_ACTIVE");
        }
        options.fenceGate?.();
        if (!capability.hosts.includes(host) || !pathAllowed(capability, path)) {
          throw makeRealmError("POLICY_DENIED");
        }
        options.admitCapability?.(capability.id);
        options.admitEgress?.(host, HTTPS_PORT);
        // A decision that reaches the resolver is the only one charged to the capability's window (no await since the check).
        windows.get(capability.id)?.push(monotonicMs());
        const credential = await resolve(capability, host, path);
        grant = { ...credential, expiresAtMs: nowMs() + capability.ttlSeconds * 1000 };
      } catch (error: unknown) {
        const code = refusalCode(error);
        write({ ...base, phase: "result", outcome: code });
        throw refuse(capability?.id, error instanceof RealmError ? error : makeRealmError(code));
      }
      write({ ...base, phase: "result", outcome: "ok" });
      record(parsed.capabilityId, "ok");
      return grant;
    },
    describe(): BrokerStatus {
      return {
        capabilities: capabilities.map((capability) => {
          const tally = tallies.get(capability.id);
          return {
            id: capability.id,
            kind: capability.kind,
            source: capability.source.type,
            hosts: [...capability.hosts],
            paths: [...capability.paths],
            ttlSeconds: capability.ttlSeconds,
            rate: { requests: capability.rate.requests, windowSeconds: capability.rate.windowMs / 1000 },
            granted: tally?.granted ?? 0,
            refused: tally?.refused ?? 0,
            lastOutcome: tally?.lastOutcome ?? null,
          };
        }),
        unattributedRefused,
      };
    },
  };
}
