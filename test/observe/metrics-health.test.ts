import { test } from "node:test";
import assert from "node:assert/strict";
import { createMetrics, isMetricsSnapshot } from "../../src/observe/metrics.js";

function registry() {
  return createMetrics({ now: () => new Date("2026-12-19T10:00:00.000Z"), monotonicMs: () => 0 });
}

void test("a daemon that has judged nothing reports empty health and drift rows, and the snapshot validates", () => {
  const snapshot = registry().snapshot();
  assert.deepEqual(snapshot.sessionHealth, []);
  assert.deepEqual(snapshot.sessionDrift, []);
  assert.ok(isMetricsSnapshot(snapshot));
});

void test("the verdict row of a session is replaced in place, keeps its heal attempts, and rows are sorted by session id", () => {
  const metrics = registry();
  metrics.setSessionHealth("pb", "healthy", 0);
  metrics.setSessionHealth("pa", "burning", 66.667);
  metrics.recordHealAttempt("pa");
  metrics.recordHealAttempt("pa");
  metrics.setSessionHealth("pa", "degraded", 1.333);
  assert.deepEqual(metrics.snapshot().sessionHealth, [
    { sessionId: "pa", verdict: "degraded", burnRate: 1.333, healAttempts: 2 },
    { sessionId: "pb", verdict: "healthy", burnRate: 0, healAttempts: 0 },
  ]);
});

void test("a heal attempt for a session with no verdict row is ignored, as is a verdict outside the closed vocabulary or a bad rate", () => {
  const metrics = registry();
  metrics.recordHealAttempt("pa");
  metrics.setSessionHealth("pa", "on fire", 1);
  metrics.setSessionHealth("pa", "healthy", -1);
  metrics.setSessionHealth("pa", "healthy", Number.NaN);
  metrics.setSessionHealth("pa", "healthy", Number.POSITIVE_INFINITY);
  metrics.setSessionHealth("", "healthy", 0);
  metrics.setSessionHealth("x".repeat(129), "healthy", 0);
  assert.deepEqual(metrics.snapshot().sessionHealth, []);
});

void test("the drift row counts detected dimensions and follows the last report", () => {
  const metrics = registry();
  metrics.setSessionDrift("pa", 0);
  metrics.recordDriftDetected("pa", 0);
  assert.deepEqual(metrics.snapshot().sessionDrift, [{ sessionId: "pa", drifted: false, driftedDimensions: 0, detections: 0 }]);
  metrics.setSessionDrift("pa", 2);
  metrics.recordDriftDetected("pa", 2);
  metrics.setSessionDrift("pa", 1);
  assert.deepEqual(metrics.snapshot().sessionDrift, [{ sessionId: "pa", drifted: true, driftedDimensions: 1, detections: 2 }]);
  metrics.recordDriftDetected("pb", 1);
  metrics.setSessionDrift("pb", -1);
  metrics.setSessionDrift("pb", 1.5);
  assert.equal(metrics.snapshot().sessionDrift?.length, 1, "no row from a detection with no report, or from a bad count");
});

void test("forgetting a session drops its health and drift rows only", () => {
  const metrics = registry();
  metrics.setSessionHealth("pa", "healthy", 0);
  metrics.setSessionDrift("pa", 0);
  metrics.recordStatusLatency("pa", 5);
  metrics.forgetSession("pa");
  const snapshot = metrics.snapshot();
  assert.deepEqual(snapshot.sessionHealth, []);
  assert.deepEqual(snapshot.sessionDrift, []);
  assert.equal(snapshot.statusLatency?.length, 1, "the status latency row is the registry's own and stays");
});

void test("each row list keeps at most 256 sessions", () => {
  const metrics = registry();
  for (let index = 0; index < 300; index += 1) {
    metrics.setSessionHealth(`p${String(index)}`, "healthy", 0);
    metrics.setSessionDrift(`p${String(index)}`, 0);
  }
  assert.equal(metrics.snapshot().sessionHealth?.length, 256);
  assert.equal(metrics.snapshot().sessionDrift?.length, 256);
});

void test("the snapshot validator accepts the new rows, a snapshot without them, and refuses a malformed row", () => {
  const metrics = registry();
  metrics.setSessionHealth("pa", "burning", 3);
  metrics.setSessionDrift("pa", 1);
  const snapshot = JSON.parse(JSON.stringify(metrics.snapshot())) as Record<string, unknown>;
  assert.ok(isMetricsSnapshot(snapshot));
  const older = { ...snapshot };
  delete older["sessionHealth"];
  delete older["sessionDrift"];
  assert.ok(isMetricsSnapshot(older), "a snapshot from an older daemon carries neither key");
  const badRows: readonly Record<string, unknown>[] = [
    { ...snapshot, sessionHealth: [{ sessionId: "pa", verdict: "bogus", burnRate: 1, healAttempts: 0 }] },
    { ...snapshot, sessionHealth: [{ sessionId: "pa", verdict: "healthy", burnRate: 1 }] },
    { ...snapshot, sessionHealth: [{ sessionId: "pa", verdict: "healthy", burnRate: 1, healAttempts: 0, extra: true }] },
    { ...snapshot, sessionHealth: {} },
    { ...snapshot, sessionDrift: [{ sessionId: "pa", drifted: "yes", driftedDimensions: 1, detections: 1 }] },
    { ...snapshot, sessionDrift: [{ sessionId: "", drifted: true, driftedDimensions: 1, detections: 1 }] },
  ];
  for (const candidate of badRows) {
    assert.equal(isMetricsSnapshot(candidate), false);
  }
});
