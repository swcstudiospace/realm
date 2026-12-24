// The Realm event envelope (Realm 20, E19, SPE-51416): the versioned, typed, redacted record Realm emits for the fabric
// (Substrate, Core) to tail. One envelope is one JSON line of the events spool (src/events/spool.ts). The contract and its
// compatibility rules are docs/integration/events.md.
//
// The envelope is derived from facts Realm already has: the lifecycle bus (state transitions and rejected transitions),
// the binding receipt a pre-flight issued, the startup reap, a reconcile flight and a budget breach. Every payload is
// numbers, closed vocabularies and digests, and it is run through the audit redactor before it is built, so a secret that
// slips into a free-text field (a transition reason) never reaches the spool.
//
// Delivery is at-most-once into a local spool: an event is appended once or, when the spool cannot be written, dropped and
// counted (never queued or retried). sessionId + seq is unique and monotonic per session (the spool allocates seq under an
// owned lock and persists it durably, so it survives a restart and an eviction), and eventId is a digest of the envelope's
// identity, so a consumer that sees the same line twice dedupes on either. Realm only emits: it never writes into a Substrate
// path, and the spool adds no network egress.

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { redactValue } from "../audit/redact.js";
import type { RealmEvent } from "../core/events.js";

// The schema version of the envelope. A change a reader of this version cannot ignore (a removed or retyped envelope field,
// a changed meaning) bumps it; adding an event name or a payload field does not.
const EVENT_SCHEMA_VERSION = 1;

// The event names of schema version 1. A reader ignores a name it does not know (additive changes never bump the version).
export type EventName =
  | "realm.lifecycle.transition"
  | "realm.lifecycle.transition.rejected"
  | "realm.binding.receipt.issued"
  | "realm.binding.receipt.verified"
  | "realm.binding.receipt.refused"
  | "realm.reap.completed"
  | "realm.reconcile.completed"
  | "realm.budget.breach"
  | "realm.budget.forecast"
  | "realm.checkpoint.boundary"
  | "realm.lease.fenced"
  | "realm.lease.reaped"
  | "realm.cleanroom.completed"
  | "realm.reset.completed"
  | "realm.crew.created"
  | "realm.crew.handoff.completed"
  | "realm.crew.handoff.failed"
  | "realm.crew.dissolved"
  | "realm.health.heal"
  | "realm.health.escalated"
  | "realm.drift.reprovision.proposed";

// The reserved session scope of an event that belongs to the daemon and no session (the startup reap).
export const DAEMON_SCOPE = "daemon";

// What a producer hands the sink: everything but the sequence number and the id, which the sink assigns.
export interface EventDraft {
  readonly name: EventName;
  readonly sessionId: string;
  readonly correlationId: string;
  readonly ts: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface EventEnvelope {
  readonly schemaVersion: typeof EVENT_SCHEMA_VERSION;
  // A digest of the envelope's identity (session, seq, name, ts): stable across re-delivery, so a consumer dedupes on it.
  readonly eventId: string;
  readonly name: EventName;
  readonly sessionId: string;
  // Monotonic per session; a scope the spool has never tracked starts above the spool's high-water mark (1 on a fresh spool). Gaps are possible
  // (a reservation whose append was lost); a repeat is not.
  readonly seq: number;
  // Joins the event to the audit line or log line of the same flight.
  readonly correlationId: string;
  readonly ts: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

// The largest serialised envelope, in bytes. A payload that would pass it is dropped to a marker, so one event can never
// outgrow the spool's rotation unit.
export const MAX_ENVELOPE_BYTES = 8192;

const SESSION_SCOPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CORRELATION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const EVENT_ID_PATTERN = /^evt_[0-9a-f]{32}$/;

// True when a session scope is in the set the spool accepts: the same safe characters as a session id.
export function isEventScope(value: unknown): value is string {
  return typeof value === "string" && SESSION_SCOPE_PATTERN.test(value);
}

// The identity digest of an envelope. It proves self-consistency (a line edited after the fact no longer matches), not
// issuance: anyone can recompute it over a forged body.
function eventIdOf(sessionId: string, seq: number, name: string, ts: string): string {
  const digest = createHash("sha256").update(`${sessionId}\n${String(seq)}\n${name}\n${ts}`, "utf8").digest("hex");
  return `evt_${digest.slice(0, 32)}`;
}

// Builds the envelope of a draft at a sequence number. The payload is redacted here, before anything is serialised, and a
// payload that cannot be serialised or would pass MAX_ENVELOPE_BYTES is replaced by a marker that names the fact, so the
// event is still delivered and the loss is visible. Throws a TypeError, which the emitter catches and counts as a drop, only for
// a draft whose own fields are malformed, which no producer in this repository builds.
export function buildEnvelope(draft: EventDraft, seq: number): EventEnvelope {
  if (!isEventScope(draft.sessionId) || !CORRELATION_PATTERN.test(draft.correlationId) || !Number.isInteger(seq) || seq < 1) {
    throw new TypeError("malformed event draft");
  }
  const base = {
    schemaVersion: EVENT_SCHEMA_VERSION,
    eventId: eventIdOf(draft.sessionId, seq, draft.name, draft.ts),
    name: draft.name,
    sessionId: draft.sessionId,
    seq,
    correlationId: draft.correlationId,
    ts: draft.ts,
  } as const;
  const redacted = redactValue(draft.payload);
  // redactValue builds null-prototype objects; the spread gives the payload an ordinary prototype, so an envelope compares equal to the
  // same envelope read back from the spool (the spread defines own keys, so a "__proto__" key stays an ordinary property).
  const payload = isPlainRecord(redacted) ? { ...redacted } : { redacted: true };
  const envelope: EventEnvelope = { ...base, payload };
  if (serialisedSize(envelope) <= MAX_ENVELOPE_BYTES) {
    return envelope;
  }
  return { ...base, payload: { truncated: true } };
}

function serialisedSize(envelope: EventEnvelope): number {
  try {
    return Buffer.byteLength(JSON.stringify(envelope), "utf8");
  } catch {
    // A payload JSON cannot carry (a cycle, a BigInt) is oversized by definition: it is replaced by the marker.
    return Number.POSITIVE_INFINITY;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// One envelope as the JSON line the spool appends (without the newline).
export function serializeEnvelope(envelope: EventEnvelope): string {
  return JSON.stringify(envelope);
}

// What reading one spool line yields: an envelope this reader understands, an envelope of a newer schema version it skips,
// or a line that is not an envelope at all (a torn write, a foreign line).
export type ParsedEventLine =
  | { readonly kind: "event"; readonly envelope: EventEnvelope }
  | { readonly kind: "unsupported"; readonly schemaVersion: number }
  | { readonly kind: "invalid" };

// Parses and validates one spool line. A line is an event only when every envelope field has its shape and eventId matches
// the digest of the envelope's identity. A reader of schema version 1 skips a higher schemaVersion (compatibility rule 3 of
// docs/integration/events.md) and ignores an event name it does not know by still returning it: the name check is the
// consumer's, because new names are additive.
export function parseEventLine(line: string): ParsedEventLine {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { kind: "invalid" };
  }
  if (!isPlainRecord(value)) {
    return { kind: "invalid" };
  }
  const version = value["schemaVersion"];
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    return { kind: "invalid" };
  }
  if (version > EVENT_SCHEMA_VERSION) {
    return { kind: "unsupported", schemaVersion: version };
  }
  const { eventId, name, sessionId, seq, correlationId, ts, payload } = value;
  if (
    typeof eventId !== "string" ||
    !EVENT_ID_PATTERN.test(eventId) ||
    typeof name !== "string" ||
    !isEventScope(sessionId) ||
    typeof seq !== "number" ||
    !Number.isInteger(seq) ||
    seq < 1 ||
    typeof correlationId !== "string" ||
    !CORRELATION_PATTERN.test(correlationId) ||
    typeof ts !== "string" ||
    Number.isNaN(Date.parse(ts)) ||
    !isPlainRecord(payload) ||
    eventIdOf(sessionId, seq, name, ts) !== eventId
  ) {
    return { kind: "invalid" };
  }
  // The name is checked for shape only: a name added in a later 1.x release is delivered, and the consumer ignores it.
  if (!/^[a-z][a-z0-9.]{0,63}$/.test(name)) {
    return { kind: "invalid" };
  }
  return {
    kind: "event",
    envelope: { schemaVersion: EVENT_SCHEMA_VERSION, eventId, name: name as EventName, sessionId, seq, correlationId, ts, payload },
  };
}

// The draft a lifecycle bus event becomes. The correlation id is the emitter's: the bus events carry none of their own, and
// the timestamp is the event's own `at`.
export function draftFromBusEvent(event: RealmEvent, correlationId: string): EventDraft {
  if (event.type === "state.transition") {
    return {
      name: "realm.lifecycle.transition",
      sessionId: event.sessionId,
      correlationId,
      ts: event.at,
      payload: {
        from: event.from,
        to: event.to,
        reason: event.reason,
        ...(event.recoveredCode === undefined ? {} : { recoveredCode: event.recoveredCode }),
      },
    };
  }
  return {
    name: "realm.lifecycle.transition.rejected",
    sessionId: event.sessionId,
    correlationId,
    ts: event.at,
    payload: { from: event.from, to: event.to, contractVersion: event.contractVersion },
  };
}
