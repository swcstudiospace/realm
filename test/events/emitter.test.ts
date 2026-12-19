import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createEventBus } from "../../src/core/events.js";
import { buildEnvelope, type EventDraft } from "../../src/events/envelope.js";
import { createEventEmitter, type EventCounters } from "../../src/events/emitter.js";
import type { EventSink, SinkResult } from "../../src/events/sink.js";
import { HEALTH_FILE, createSpoolSink, readSpool, readSpoolHealth } from "../../src/events/spool.js";
import { isCorrelationId } from "../../src/observe/ids.js";
import type { LogFields, Logger } from "../../src/observe/logger.js";
import { createMetrics, isMetricsSnapshot } from "../../src/observe/metrics.js";

const T0 = "2026-12-19T10:00:00.000Z";

interface RecordingSink extends EventSink {
  readonly drafts: EventDraft[];
  // Results handed out first-in first-out; once empty every delivery succeeds.
  readonly script: (SinkResult | "throw")[];
}

function recordingSink(): RecordingSink {
  const drafts: EventDraft[] = [];
  const script: (SinkResult | "throw")[] = [];
  return {
    drafts,
    script,
    deliver(draft) {
      drafts.push(draft);
      const next = script.shift();
      if (next === "throw") {
        throw new Error("sink exploded");
      }
      return next ?? { ok: true, envelope: buildEnvelope(draft, drafts.length) };
    },
  };
}

interface FakeCounters extends EventCounters {
  emitted: number;
  dropped: number;
}

function fakeCounters(): FakeCounters {
  const counters: FakeCounters = {
    emitted: 0,
    dropped: 0,
    recordEventEmitted() {
      counters.emitted += 1;
    },
    recordEventDropped() {
      counters.dropped += 1;
    },
  };
  return counters;
}

interface FakeLogger extends Logger {
  readonly warnings: { readonly event: string; readonly fields: LogFields | undefined }[];
}

function fakeLogger(): FakeLogger {
  const warnings: { readonly event: string; readonly fields: LogFields | undefined }[] = [];
  const logger: FakeLogger = {
    warnings,
    debug: () => undefined,
    info: () => undefined,
    warn(event, fields) {
      warnings.push({ event, fields });
    },
    error: () => undefined,
    child: () => logger,
    droppedLines: () => 0,
  };
  return logger;
}

function tempDir(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "realm-emitter-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

// A clock the test advances by hand.
function clock(start = T0): { readonly now: () => Date; set(iso: string): void } {
  let current = new Date(start);
  return {
    now: () => current,
    set(iso) {
      current = new Date(iso);
    },
  };
}

const WRITE_FAILURE: SinkResult = { ok: false, category: "write" };

void test("emit: a delivered event is counted once and carries the injected clock and a correlation id", () => {
  const sink = recordingSink();
  const counters = fakeCounters();
  const emitter = createEventEmitter({ sink, clock: clock().now, counters });
  emitter.emit({ name: "realm.reap.completed", sessionId: "daemon", payload: { adopted: 1 } });
  assert.equal(counters.emitted, 1);
  assert.equal(counters.dropped, 0);
  assert.equal(sink.drafts.length, 1);
  const draft = sink.drafts[0];
  assert.equal(draft?.name, "realm.reap.completed");
  assert.equal(draft?.sessionId, "daemon");
  assert.equal(draft?.ts, T0);
  assert.deepEqual(draft?.payload, { adopted: 1 });
  assert.equal(isCorrelationId(draft?.correlationId), true);
});

void test("emit: the caller's correlation id is kept, and a fresh one differs per event", () => {
  const sink = recordingSink();
  const emitter = createEventEmitter({ sink, clock: clock().now });
  emitter.emit({ name: "realm.reconcile.completed", sessionId: "session-1", payload: {}, correlationId: "flight-42" });
  emitter.emit({ name: "realm.reconcile.completed", sessionId: "session-1", payload: {} });
  emitter.emit({ name: "realm.reconcile.completed", sessionId: "session-1", payload: {} });
  assert.equal(sink.drafts[0]?.correlationId, "flight-42");
  assert.notEqual(sink.drafts[1]?.correlationId, sink.drafts[2]?.correlationId);
});

void test("emit: a failing sink is contained, counted as dropped, logged and recorded in the health file", (t) => {
  const healthDir = join(tempDir(t), "events");
  const sink = recordingSink();
  sink.script.push(WRITE_FAILURE);
  const counters = fakeCounters();
  const logger = fakeLogger();
  const emitter = createEventEmitter({ sink, clock: clock().now, counters, logger, healthDir });
  assert.doesNotThrow(() => {
    emitter.emit({ name: "realm.reap.completed", sessionId: "daemon", payload: {} });
  });
  assert.equal(counters.emitted, 0);
  assert.equal(counters.dropped, 1);
  assert.deepEqual(logger.warnings, [{ event: "events.dropped", fields: { name: "realm.reap.completed", category: "write" } }]);
  assert.deepEqual(readSpoolHealth(healthDir), { schema: 1, droppedTotal: 1, lastDropAt: T0, lastDropCategory: "write" });
});

void test("emit: a sink that throws is contained and counted as dropped", (t) => {
  const healthDir = join(tempDir(t), "events");
  const sink = recordingSink();
  sink.script.push("throw");
  const counters = fakeCounters();
  const emitter = createEventEmitter({ sink, clock: clock().now, counters, healthDir });
  assert.doesNotThrow(() => {
    emitter.emit({ name: "realm.reap.completed", sessionId: "daemon", payload: {} });
  });
  assert.equal(counters.dropped, 1);
  assert.equal(counters.emitted, 0);
  assert.equal(readSpoolHealth(healthDir)?.lastDropCategory, "write");
});

void test("emit: each drop adds to the health file's dropped total and keeps the failure category of the latest", (t) => {
  const healthDir = join(tempDir(t), "events");
  const sink = recordingSink();
  sink.script.push({ ok: false, category: "lock" }, { ok: false, category: "dir" });
  const time = clock();
  const emitter = createEventEmitter({ sink, clock: time.now, healthDir });
  emitter.emit({ name: "realm.reap.completed", sessionId: "daemon", payload: {} });
  time.set("2026-12-19T10:00:05.000Z");
  emitter.emit({ name: "realm.reap.completed", sessionId: "daemon", payload: {} });
  assert.deepEqual(readSpoolHealth(healthDir), {
    schema: 1,
    droppedTotal: 2,
    lastDropAt: "2026-12-19T10:00:05.000Z",
    lastDropCategory: "dir",
  });
});

void test("emit: the first success after a drop records lastOkAt once, never before the drop", (t) => {
  const healthDir = join(tempDir(t), "events");
  const sink = recordingSink();
  sink.script.push(WRITE_FAILURE);
  const time = clock();
  const emitter = createEventEmitter({ sink, clock: time.now, healthDir });
  emitter.emit({ name: "realm.reap.completed", sessionId: "daemon", payload: {} });
  time.set("2026-12-19T10:01:00.000Z");
  emitter.emit({ name: "realm.reap.completed", sessionId: "daemon", payload: {} });
  const recovered = readSpoolHealth(healthDir);
  assert.equal(recovered?.droppedTotal, 1);
  assert.equal(recovered?.lastDropAt, T0);
  assert.equal(recovered?.lastOkAt, "2026-12-19T10:01:00.000Z");
  assert.ok((recovered?.lastOkAt ?? "") >= (recovered?.lastDropAt ?? "~"));
  time.set("2026-12-19T10:02:00.000Z");
  emitter.emit({ name: "realm.reap.completed", sessionId: "daemon", payload: {} });
  assert.equal(readSpoolHealth(healthDir)?.lastOkAt, "2026-12-19T10:01:00.000Z");
});

void test("emit: a healthy emitter writes no health file", (t) => {
  const healthDir = join(tempDir(t), "events");
  const emitter = createEventEmitter({ sink: recordingSink(), clock: clock().now, healthDir });
  emitter.emit({ name: "realm.reap.completed", sessionId: "daemon", payload: {} });
  assert.equal(existsSync(join(healthDir, HEALTH_FILE)), false);
});

void test("emit: a failing sink with no counters, logger or health directory is still contained", () => {
  const sink = recordingSink();
  sink.script.push(WRITE_FAILURE, "throw");
  const emitter = createEventEmitter({ sink, clock: clock().now });
  assert.doesNotThrow(() => {
    emitter.emit({ name: "realm.reap.completed", sessionId: "daemon", payload: {} });
    emitter.emit({ name: "realm.reap.completed", sessionId: "daemon", payload: {} });
  });
  assert.equal(sink.drafts.length, 2);
});

void test("emit: a counter that throws is contained and logged", () => {
  const logger = fakeLogger();
  const counters: EventCounters = {
    recordEventEmitted() {
      throw new Error("counter exploded");
    },
    recordEventDropped() {
      throw new Error("counter exploded");
    },
  };
  const emitter = createEventEmitter({ sink: recordingSink(), clock: clock().now, counters, logger });
  assert.doesNotThrow(() => {
    emitter.emit({ name: "realm.reap.completed", sessionId: "daemon", payload: {} });
  });
  assert.deepEqual(logger.warnings.map((warning) => warning.event), ["events.emit_failed"]);
});

void test("attachBus: transitions and rejections reach the sink as drafts until the unsubscribe", () => {
  const sink = recordingSink();
  const bus = createEventBus();
  const emitter = createEventEmitter({ sink, clock: clock().now });
  const unsubscribe = emitter.attachBus(bus);
  bus.publish({ type: "state.transition", sessionId: "session-1", from: "unbound", to: "connecting", reason: "up", at: T0 });
  bus.publish({
    type: "state.transition.rejected",
    sessionId: "session-1",
    from: "active",
    to: "unbound",
    contractVersion: "1.0",
    at: "2026-12-19T10:00:01.000Z",
  });
  assert.deepEqual(sink.drafts.map((draft) => draft.name), ["realm.lifecycle.transition", "realm.lifecycle.transition.rejected"]);
  assert.deepEqual(sink.drafts[0]?.payload, { from: "unbound", to: "connecting", reason: "up" });
  assert.deepEqual(sink.drafts[1]?.payload, { from: "active", to: "unbound", contractVersion: "1.0" });
  assert.equal(sink.drafts[0]?.ts, T0);
  assert.equal(sink.drafts[1]?.ts, "2026-12-19T10:00:01.000Z");
  assert.equal(isCorrelationId(sink.drafts[0]?.correlationId), true);
  assert.notEqual(sink.drafts[0]?.correlationId, sink.drafts[1]?.correlationId);
  unsubscribe();
  bus.publish({ type: "state.transition", sessionId: "session-1", from: "connecting", to: "active", reason: "ready", at: T0 });
  assert.equal(sink.drafts.length, 2);
});

void test("attachBus: a failing sink never makes a bus publish throw", () => {
  const sink = recordingSink();
  sink.script.push("throw", WRITE_FAILURE);
  const counters = fakeCounters();
  const bus = createEventBus();
  createEventEmitter({ sink, clock: clock().now, counters }).attachBus(bus);
  assert.doesNotThrow(() => {
    bus.publish({ type: "state.transition", sessionId: "session-1", from: "unbound", to: "connecting", reason: "up", at: T0 });
    bus.publish({ type: "state.transition", sessionId: "session-1", from: "connecting", to: "active", reason: "ready", at: T0 });
  });
  assert.equal(counters.dropped, 2);
});

void test("emitter over the real spool and real metrics: counts deliveries, then drops once the directory is unusable", (t) => {
  const root = tempDir(t);
  const dir = join(root, "events");
  const metrics = createMetrics({ now: () => new Date(0), monotonicMs: () => 0 });
  const logger = fakeLogger();
  const sink = createSpoolSink({ dir });
  t.after(() => {
    sink.close();
  });
  const emitter = createEventEmitter({ sink, clock: clock().now, counters: metrics, logger, healthDir: dir });
  emitter.emit({ name: "realm.reap.completed", sessionId: "daemon", payload: { adopted: 1 } });
  emitter.emit({ name: "realm.reap.completed", sessionId: "daemon", payload: { adopted: 2 } });
  const healthy = metrics.snapshot();
  assert.deepEqual(healthy.events, { emitted: 2, dropped: 0 });
  assert.equal(isMetricsSnapshot(healthy), true);
  assert.deepEqual(readSpool(dir).events.map((event) => event.seq), [1, 2]);

  sink.close();
  rmSync(dir, { recursive: true, force: true });
  writeFileSync(dir, "occupied");
  assert.doesNotThrow(() => {
    emitter.emit({ name: "realm.reap.completed", sessionId: "daemon", payload: { adopted: 3 } });
  });
  const degraded = metrics.snapshot();
  assert.deepEqual(degraded.events, { emitted: 2, dropped: 1 });
  assert.equal(isMetricsSnapshot(degraded), true);
  assert.deepEqual(logger.warnings.find((warning) => warning.event === "events.dropped")?.fields, {
    name: "realm.reap.completed",
    category: "dir",
  });
});
