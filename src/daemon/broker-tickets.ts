// The single-use ticket layer of the credential broker (Realm 20 fix-forward FF-C-7). It sits between the relay
// (git-broker-relay.ts) and the broker (broker-core.ts) and splits one brokered request into two frames, so that a credential
// is never delivered by the request that asked for it:
//
//   issue    a frame { host, path[, capability] } is decided in full by the broker (guard window, shape, capability rate
//            window, admission audit, session state, fence, allowlists, egress phase, resolver). The credential it resolves
//            is kept here, in the daemon's memory, and the sandbox receives only { ticket, expiresAtMs }: an opaque,
//            unguessable, single-use name for that grant, bound to the session, the capability, the host and the exact
//            request path, valid for TICKET_TTL_MS.
//   redeem   a frame { host, path[, capability], ticket } releases the held credential once, and only when the ticket is
//            known, unused and unexpired, the frame names the capability, host and path it was issued for, the session is
//            still active and not fenced. A ticket is consumed by the first presentation, whether or not it matches, so a
//            second use, a use for another repository and a use after expiry are all refused POLICY_DENIED, and a mismatched
//            presentation spends the ticket. Every presentation is one admission and one result audit line (tool
//            `broker.ticket`, host and path, outcome only; the ticket and the credential are never written).
//
// The ticket ledger is bounded (MAX_LIVE_TICKETS live tickets; an issue past it is refused before anything is resolved),
// swept on every call, and emptied by revokeAll() when the session leaves `active`. Redemption attempts are rate-limited per
// session on the monotonic clock so a looping process cannot turn the audit chain into a log of guesses.
//
// What this does and does not do: the redeemed credential is still the host's own credential and is still delivered to the
// sandbox, once per ticket. The layer narrows replay, scope drift and lifetime (a grant is released at most once, for the
// request it was issued for, within seconds, and only while the session is active); it does not stop a sandbox process from
// issuing and redeeming its own ticket, and it is not a host-side proxy. docs/policy-reference.md, "brokers", states the
// remaining exposure.

import { randomBytes } from "node:crypto";
import { appendAudit, type AuditEntryInput } from "../audit/log.js";
import {
  CAPABILITY_ID_PATTERN,
  HOST_PATTERN,
  LEGACY_GIT_CAPABILITY_ID,
  isGenericRequestPath,
} from "../core/broker-registry.js";
import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import type { State } from "../core/states.js";
import { newCorrelationId } from "../observe/ids.js";
import type { BrokerGrant, BrokerRequester } from "./broker-core.js";

// A ticket as the sandbox sees it: a fixed prefix and 32 base64url characters (24 random bytes).
export const TICKET_PATTERN = /^rbt1\.[A-Za-z0-9_-]{32}$/;

// How long an issued ticket can be redeemed, in milliseconds. A grant is released within seconds or not at all.
const TICKET_TTL_MS = 10_000;
// Live tickets held at once. The broker's own windows bound how fast they are issued; this bounds the memory they pin.
const MAX_LIVE_TICKETS = 16;
// Redemption attempts per window across the session.
const REDEEM_ATTEMPTS = 120;
const REDEEM_WINDOW_MS = 60_000;
const TICKET_AUDIT_TOOL = "broker.ticket";

// What an issue answers: the ticket and the wall-clock instant (ms since the epoch) after which it is refused.
export interface BrokerTicket {
  readonly ticket: string;
  readonly expiresAtMs: number;
}

export interface TicketBrokerOptions {
  readonly sessionId: string;
  readonly stateDir: string;
  // The broker that decides and resolves at issue. Only request() is used.
  readonly broker: BrokerRequester;
  readonly readState: () => State;
  readonly nowMs: () => number;
  // The monotonic clock (ms) tickets expire and the redemption window is measured on. Absent, performance.now().
  readonly monotonicMs?: () => number;
  // Refuses (throws) while the session is fenced (E5). Absent, nothing is checked.
  readonly fenceGate?: () => void;
  // The audit writer. Production uses appendAudit; a test passes a recording or failing function.
  readonly audit?: (stateDir: string, input: AuditEntryInput) => void;
}

// The relay's requester with the ticket lifecycle: a frame without a ticket answers a BrokerTicket, a frame with one answers
// the grant.
export interface TicketBroker extends BrokerRequester {
  request(raw: unknown): Promise<BrokerTicket | BrokerGrant>;
  // Drops every live ticket, so no grant issued before it can be released. Called when the session leaves `active`.
  revokeAll(): void;
}

interface Presented {
  readonly capabilityId: string;
  readonly host: string;
  readonly path: string;
  readonly ticket: string | undefined;
}

interface LiveTicket {
  readonly capabilityId: string;
  readonly host: string;
  readonly path: string;
  readonly grant: BrokerGrant;
  readonly expiresAtMono: number;
}

// The request frame as host, path, an optional capability (absent meaning git) and an optional ticket, or undefined when it
// is not exactly that shape.
function presentedOf(raw: unknown): Presented | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const keys = Object.keys(raw);
  if (!keys.includes("host") || !keys.includes("path") || !keys.every((key) => ["host", "path", "capability", "ticket"].includes(key))) {
    return undefined;
  }
  const member = (name: string): unknown => Reflect.getOwnPropertyDescriptor(raw, name)?.value;
  const host = member("host");
  const path = member("path");
  if (typeof host !== "string" || typeof path !== "string") {
    return undefined;
  }
  const lowerHost = host.toLowerCase();
  if (!HOST_PATTERN.test(lowerHost) || !isGenericRequestPath(path)) {
    return undefined;
  }
  let capabilityId = LEGACY_GIT_CAPABILITY_ID;
  if (keys.includes("capability")) {
    const named = member("capability");
    if (typeof named !== "string" || !CAPABILITY_ID_PATTERN.test(named)) {
      return undefined;
    }
    capabilityId = named;
  }
  let ticket: string | undefined;
  if (keys.includes("ticket")) {
    const presented = member("ticket");
    if (typeof presented !== "string" || !TICKET_PATTERN.test(presented)) {
      return undefined;
    }
    ticket = presented;
  }
  return { capabilityId, host: lowerHost, path, ticket };
}

// True when the broker's answer is a grant (a credential and its expiry), which is what an issue holds.
function isGrant(answer: object): answer is BrokerGrant {
  return (
    "username" in answer &&
    "password" in answer &&
    "expiresAtMs" in answer &&
    typeof answer.username === "string" &&
    typeof answer.password === "string" &&
    typeof answer.expiresAtMs === "number"
  );
}

function refusalCode(error: unknown): ErrorCode {
  return error instanceof RealmError ? error.code : "POLICY_DENIED";
}

export function createTicketBroker(options: TicketBrokerOptions): TicketBroker {
  const { sessionId, stateDir, broker, readState, nowMs } = options;
  const monotonicMs = options.monotonicMs ?? ((): number => performance.now());
  const audit = options.audit ?? appendAudit;
  const live = new Map<string, LiveTicket>();
  const attempts: number[] = [];

  const sweep = (): void => {
    const at = monotonicMs();
    for (const [ticket, entry] of live) {
      if (at >= entry.expiresAtMono) {
        live.delete(ticket);
      }
    }
  };

  const write = (input: AuditEntryInput): void => {
    try {
      audit(stateDir, input);
    } catch (error: unknown) {
      throw error instanceof RealmError ? error : makeRealmError("AUDIT_WRITE_FAILED");
    }
  };

  // True, and the attempt recorded, while fewer than REDEEM_ATTEMPTS lie within the last REDEEM_WINDOW_MS.
  const attemptAllowed = (): boolean => {
    const at = monotonicMs();
    while (attempts.length > 0 && at - (attempts[0] ?? at) >= REDEEM_WINDOW_MS) {
      attempts.shift();
    }
    if (attempts.length >= REDEEM_ATTEMPTS) {
      return false;
    }
    attempts.push(at);
    return true;
  };

  const issue = async (raw: unknown, presented: Presented): Promise<BrokerTicket> => {
    sweep();
    if (live.size >= MAX_LIVE_TICKETS) {
      throw makeRealmError("POLICY_DENIED");
    }
    // The broker decides, charges its windows, audits and resolves; a refusal propagates unchanged.
    const grant = await broker.request(raw);
    if (!isGrant(grant)) {
      throw makeRealmError("POLICY_DENIED");
    }
    const ticket = `rbt1.${randomBytes(24).toString("base64url")}`;
    live.set(ticket, {
      capabilityId: presented.capabilityId,
      host: presented.host,
      path: presented.path,
      grant,
      expiresAtMono: monotonicMs() + TICKET_TTL_MS,
    });
    return { ticket, expiresAtMs: nowMs() + TICKET_TTL_MS };
  };

  const redeem = (presented: Presented, ticket: string): BrokerGrant => {
    if (!attemptAllowed()) {
      throw makeRealmError("POLICY_DENIED");
    }
    const base = {
      sessionId,
      tool: TICKET_AUDIT_TOOL,
      path: `${presented.host}/${presented.path.replace(/^\//, "")}`,
      correlationId: newCorrelationId(),
    } as const;
    write({ ...base, phase: "admission", outcome: "ok" });
    let grant: BrokerGrant;
    try {
      sweep();
      // The first presentation consumes the ticket, whatever it names, so no ticket is ever tried twice.
      const entry = live.get(ticket);
      live.delete(ticket);
      if (
        entry === undefined ||
        entry.capabilityId !== presented.capabilityId ||
        entry.host !== presented.host ||
        entry.path !== presented.path
      ) {
        throw makeRealmError("POLICY_DENIED");
      }
      if (readState() !== "active") {
        throw makeRealmError("REALM_NOT_ACTIVE");
      }
      options.fenceGate?.();
      grant = entry.grant;
    } catch (error: unknown) {
      write({ ...base, phase: "result", outcome: refusalCode(error) });
      throw error instanceof RealmError ? error : makeRealmError("POLICY_DENIED");
    }
    write({ ...base, phase: "result", outcome: "ok" });
    return grant;
  };

  return {
    async request(raw: unknown): Promise<BrokerTicket | BrokerGrant> {
      const presented = presentedOf(raw);
      if (presented === undefined) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      if (presented.ticket !== undefined) {
        return redeem(presented, presented.ticket);
      }
      return await issue(raw, presented);
    },
    revokeAll(): void {
      live.clear();
    },
  };
}
