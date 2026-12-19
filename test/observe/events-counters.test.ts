import { test } from "node:test";
import assert from "node:assert/strict";
import { createMetrics, isMetricsSnapshot } from "../../src/observe/metrics.js";

function registry(): ReturnType<typeof createMetrics> {
  return createMetrics({ now: () => new Date(0), monotonicMs: () => 0 });
}

// A deep copy the test may edit without touching the registry's own state.
function clone(value: unknown): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

void test("event counters: a fresh registry reports zero emitted and zero dropped", () => {
  assert.deepEqual(registry().snapshot().events, { emitted: 0, dropped: 0 });
});

void test("event counters: emitted and dropped count independently", () => {
  const metrics = registry();
  metrics.recordEventEmitted();
  metrics.recordEventEmitted();
  metrics.recordEventEmitted();
  metrics.recordEventDropped();
  assert.deepEqual(metrics.snapshot().events, { emitted: 3, dropped: 1 });
  metrics.recordEventDropped();
  assert.deepEqual(metrics.snapshot().events, { emitted: 3, dropped: 2 });
});

void test("event counters: a snapshot is a copy, so counting on does not change one already taken", () => {
  const metrics = registry();
  metrics.recordEventEmitted();
  const taken = metrics.snapshot();
  metrics.recordEventEmitted();
  assert.deepEqual(taken.events, { emitted: 1, dropped: 0 });
  assert.deepEqual(metrics.snapshot().events, { emitted: 2, dropped: 0 });
});

void test("isMetricsSnapshot: a snapshot with event counters validates", () => {
  const metrics = registry();
  metrics.recordEventEmitted();
  metrics.recordEventDropped();
  assert.equal(isMetricsSnapshot(metrics.snapshot()), true);
  assert.equal(isMetricsSnapshot(clone(metrics.snapshot())), true);
});

void test("isMetricsSnapshot: an events value with an extra key, a missing key or a non-number is refused", () => {
  const base = clone(registry().snapshot());
  assert.equal(isMetricsSnapshot(base), true);
  const refused: readonly unknown[] = [
    { emitted: 0, dropped: 0, retried: 0 },
    { emitted: 0 },
    { dropped: 0 },
    {},
    { emitted: "0", dropped: 0 },
    { emitted: 0, dropped: null },
    { emitted: Number.NaN, dropped: 0 },
    [0, 0],
    null,
    5,
  ];
  for (const events of refused) {
    // JSON turns NaN into null, so the candidate is assembled directly rather than cloned.
    assert.equal(isMetricsSnapshot({ ...base, events }), false, `accepted ${JSON.stringify(events)}`);
  }
});

void test("isMetricsSnapshot: a snapshot from an older daemon without the events key still validates", () => {
  const older = clone(registry().snapshot());
  assert.equal("events" in older, true);
  delete older["events"];
  assert.equal("events" in older, false);
  assert.equal(isMetricsSnapshot(older), true);
});
