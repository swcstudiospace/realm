import { Buffer } from "node:buffer";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { RealmEvent } from "../../src/core/events.js";
import {
  MAX_ENVELOPE_BYTES,
  buildEnvelope,
  draftFromBusEvent,
  parseEventLine,
  serializeEnvelope,
  type EventDraft,
  type EventName,
} from "../../src/events/envelope.js";

const TS = "2026-12-19T10:00:00.000Z";

function draft(overrides: Partial<EventDraft> = {}): EventDraft {
  return {
    name: "realm.reap.completed",
    sessionId: "session-1",
    correlationId: "corr-1",
    ts: TS,
    payload: { containersRemoved: 1 },
    ...overrides,
  };
}

function payloadOf(envelope: { readonly payload: Readonly<Record<string, unknown>> }, key: string): unknown {
  return envelope.payload[key];
}

void test("buildEnvelope: schema version 1, deterministic evt_ id, validates through parseEventLine", () => {
  const first = buildEnvelope(draft(), 1);
  const again = buildEnvelope(draft(), 1);
  assert.equal(first.schemaVersion, 1);
  assert.match(first.eventId, /^evt_[0-9a-f]{32}$/);
  assert.equal(first.eventId, again.eventId);
  assert.equal(first.seq, 1);
  assert.equal(first.sessionId, "session-1");
  assert.equal(first.correlationId, "corr-1");
  assert.equal(first.ts, TS);
  assert.deepEqual(first.payload, { containersRemoved: 1 });
  const parsed = parseEventLine(serializeEnvelope(first));
  assert.equal(parsed.kind, "event");
  if (parsed.kind === "event") {
    assert.deepEqual(parsed.envelope, first);
  }
});

void test("buildEnvelope: the event id changes with the seq, the name, the timestamp and the session", () => {
  const base = buildEnvelope(draft(), 1).eventId;
  const ids = new Set([
    base,
    buildEnvelope(draft(), 2).eventId,
    buildEnvelope(draft({ name: "realm.reconcile.completed" }), 1).eventId,
    buildEnvelope(draft({ ts: "2026-12-19T10:00:00.001Z" }), 1).eventId,
    buildEnvelope(draft({ sessionId: "session-2" }), 1).eventId,
  ]);
  assert.equal(ids.size, 5);
});

void test("buildEnvelope: secrets in the payload are redacted and never reach the serialised line", () => {
  const envelope = buildEnvelope(
    draft({
      payload: {
        reason: "upstream failed with Bearer abc123SECRETvalue",
        token: "supersecretvalue",
        nested: { apiKey: "nestedsecretvalue" },
        note: "AKIAIOSFODNN7EXAMPLE",
      },
    }),
    3,
  );
  assert.equal(payloadOf(envelope, "reason"), "upstream failed with [REDACTED]");
  assert.equal(payloadOf(envelope, "token"), "[REDACTED]");
  assert.deepEqual(payloadOf(envelope, "nested"), { apiKey: "[REDACTED]" });
  assert.equal(payloadOf(envelope, "note"), "[REDACTED]");
  const line = serializeEnvelope(envelope);
  for (const secret of ["abc123SECRETvalue", "supersecretvalue", "nestedsecretvalue", "AKIAIOSFODNN7EXAMPLE"]) {
    assert.equal(line.includes(secret), false, `the line carries ${secret}`);
  }
});

void test("buildEnvelope: a payload past the envelope bound becomes the truncated marker and the event is still valid", () => {
  const envelope = buildEnvelope(draft({ payload: { blob: "x".repeat(MAX_ENVELOPE_BYTES * 2) } }), 1);
  assert.deepEqual(envelope.payload, { truncated: true });
  const line = serializeEnvelope(envelope);
  assert.ok(Buffer.byteLength(line, "utf8") <= MAX_ENVELOPE_BYTES);
  assert.equal(parseEventLine(line).kind, "event");
});

void test("buildEnvelope: a payload that sits just under the bound is kept whole", () => {
  const envelope = buildEnvelope(draft({ payload: { blob: "x".repeat(MAX_ENVELOPE_BYTES - 1024) } }), 1);
  assert.equal(typeof payloadOf(envelope, "blob"), "string");
  assert.ok(Buffer.byteLength(serializeEnvelope(envelope), "utf8") <= MAX_ENVELOPE_BYTES);
});

void test("buildEnvelope: a payload that cannot be serialised is replaced, not thrown", () => {
  const cyclic: Record<string, unknown> = { count: 1 };
  cyclic["self"] = cyclic;
  const withCycle = buildEnvelope(draft({ payload: cyclic }), 1);
  assert.equal(payloadOf(withCycle, "count"), 1);
  assert.equal(payloadOf(withCycle, "self"), "[REDACTED]");
  assert.equal(parseEventLine(serializeEnvelope(withCycle)).kind, "event");

  const hostile = new Proxy<Record<string, unknown>>(
    {},
    {
      ownKeys: () => {
        throw new Error("hostile payload");
      },
    },
  );
  const withProxy = buildEnvelope(draft({ payload: hostile }), 1);
  assert.deepEqual(withProxy.payload, { redacted: true });
  assert.equal(parseEventLine(serializeEnvelope(withProxy)).kind, "event");
});

void test("buildEnvelope: a malformed draft throws", () => {
  assert.throws(() => buildEnvelope(draft({ sessionId: "bad/session" }), 1), TypeError);
  assert.throws(() => buildEnvelope(draft({ sessionId: "" }), 1), TypeError);
  assert.throws(() => buildEnvelope(draft({ correlationId: " not valid" }), 1), TypeError);
  assert.throws(() => buildEnvelope(draft({ correlationId: "" }), 1), TypeError);
  assert.throws(() => buildEnvelope(draft(), 0), TypeError);
  assert.throws(() => buildEnvelope(draft(), -1), TypeError);
  assert.throws(() => buildEnvelope(draft(), 1.5), TypeError);
  assert.throws(() => buildEnvelope(draft(), Number.NaN), TypeError);
});

void test("parseEventLine: a torn line, a non-object and a missing version are invalid", () => {
  const line = serializeEnvelope(buildEnvelope(draft(), 1));
  assert.deepEqual(parseEventLine(line.slice(0, line.length - 7)), { kind: "invalid" });
  assert.deepEqual(parseEventLine(""), { kind: "invalid" });
  assert.deepEqual(parseEventLine("[1,2,3]"), { kind: "invalid" });
  assert.deepEqual(parseEventLine("42"), { kind: "invalid" });
  assert.deepEqual(parseEventLine("null"), { kind: "invalid" });
  assert.deepEqual(parseEventLine(JSON.stringify({ eventId: "x" })), { kind: "invalid" });
  const record = JSON.parse(line) as Record<string, unknown>;
  assert.deepEqual(parseEventLine(JSON.stringify({ ...record, schemaVersion: 0 })), { kind: "invalid" });
  assert.deepEqual(parseEventLine(JSON.stringify({ ...record, schemaVersion: "1" })), { kind: "invalid" });
});

void test("parseEventLine: a higher schema version is unsupported, not invalid", () => {
  const record = JSON.parse(serializeEnvelope(buildEnvelope(draft(), 1))) as Record<string, unknown>;
  assert.deepEqual(parseEventLine(JSON.stringify({ ...record, schemaVersion: 2 })), { kind: "unsupported", schemaVersion: 2 });
  assert.deepEqual(parseEventLine(JSON.stringify({ schemaVersion: 7, anything: "else" })), { kind: "unsupported", schemaVersion: 7 });
});

void test("parseEventLine: a field edited after the fact no longer matches its event id", () => {
  const record = JSON.parse(serializeEnvelope(buildEnvelope(draft(), 1))) as Record<string, unknown>;
  assert.deepEqual(parseEventLine(JSON.stringify({ ...record, ts: "2026-12-19T10:00:01.000Z" })), { kind: "invalid" });
  assert.deepEqual(parseEventLine(JSON.stringify({ ...record, seq: 2 })), { kind: "invalid" });
  assert.deepEqual(parseEventLine(JSON.stringify({ ...record, sessionId: "session-2" })), { kind: "invalid" });
  assert.deepEqual(parseEventLine(JSON.stringify({ ...record, name: "realm.reconcile.completed" })), { kind: "invalid" });
  assert.deepEqual(parseEventLine(JSON.stringify({ ...record, eventId: `evt_${"0".repeat(32)}` })), { kind: "invalid" });
  assert.deepEqual(parseEventLine(JSON.stringify({ ...record, eventId: "not-an-id" })), { kind: "invalid" });
  assert.deepEqual(parseEventLine(JSON.stringify({ ...record, payload: "text" })), { kind: "invalid" });
  assert.deepEqual(parseEventLine(JSON.stringify({ ...record, correlationId: "bad id" })), { kind: "invalid" });
});

void test("parseEventLine: an unknown but well-shaped name is still returned, a badly shaped one is not", () => {
  const future = buildEnvelope(draft({ name: "realm.future.thing" as string as EventName }), 4);
  const parsed = parseEventLine(serializeEnvelope(future));
  assert.equal(parsed.kind, "event");
  if (parsed.kind === "event") {
    assert.equal(parsed.envelope.name, "realm.future.thing");
    assert.equal(parsed.envelope.seq, 4);
  }
  const shouting = buildEnvelope(draft({ name: "Not A Name" as string as EventName }), 4);
  assert.deepEqual(parseEventLine(serializeEnvelope(shouting)), { kind: "invalid" });
});

void test("draftFromBusEvent: a state transition becomes the lifecycle transition draft", () => {
  const event: RealmEvent = {
    type: "state.transition",
    sessionId: "session-1",
    from: "unbound",
    to: "connecting",
    reason: "up requested",
    at: TS,
  };
  const mapped = draftFromBusEvent(event, "corr-9");
  assert.equal(mapped.name, "realm.lifecycle.transition");
  assert.equal(mapped.sessionId, "session-1");
  assert.equal(mapped.correlationId, "corr-9");
  assert.equal(mapped.ts, TS);
  assert.deepEqual(mapped.payload, { from: "unbound", to: "connecting", reason: "up requested" });
  assert.equal("recoveredCode" in mapped.payload, false);
});

void test("draftFromBusEvent: a recovered transition carries its recovered code", () => {
  const event: RealmEvent = {
    type: "state.transition",
    sessionId: "session-1",
    from: "error",
    to: "connecting",
    reason: "recovered a stale container",
    at: TS,
    recoveredCode: "SCHEMA_INVALID",
  };
  const mapped = draftFromBusEvent(event, "corr-9");
  assert.deepEqual(mapped.payload, {
    from: "error",
    to: "connecting",
    reason: "recovered a stale container",
    recoveredCode: "SCHEMA_INVALID",
  });
});

void test("draftFromBusEvent: a rejected transition cites the contract version and leaves out the reason", () => {
  const event: RealmEvent = {
    type: "state.transition.rejected",
    sessionId: "session-2",
    from: "active",
    to: "unbound",
    contractVersion: "1.0",
    at: TS,
  };
  const mapped = draftFromBusEvent(event, "corr-10");
  assert.equal(mapped.name, "realm.lifecycle.transition.rejected");
  assert.equal(mapped.sessionId, "session-2");
  assert.equal(mapped.correlationId, "corr-10");
  assert.equal(mapped.ts, TS);
  assert.deepEqual(mapped.payload, { from: "active", to: "unbound", contractVersion: "1.0" });
  assert.equal(buildEnvelope(mapped, 1).name, "realm.lifecycle.transition.rejected");
});
