import { test } from "node:test";
import assert from "node:assert/strict";
import { createMetrics } from "../../src/observe/metrics.js";
import { scopeMetrics, SliRecorder } from "../../src/health/sli-recorder.js";

const WINDOW = 10_000;
// The documented bound of one event list (src/health/sli-recorder.ts), pinned as a literal.
const MAX_EVENTS = 4096;

function registry() {
  return createMetrics({ now: () => new Date("2026-12-19T10:00:00.000Z"), monotonicMs: () => 0 });
}

void test("events are kept per session, and a read drops what is older than the window", () => {
  const recorder = new SliRecorder();
  recorder.recordExec("p1", 1_000, false);
  recorder.recordExec("p1", 9_000, true);
  recorder.recordExec("p2", 9_000, true);
  recorder.recordStatus("p1", 9_500, 12);
  recorder.recordProbe("p1", 9_600, false);
  recorder.recordRecovery("p1", 9_700);
  const early = recorder.samplesOf("p1", 9_999, WINDOW);
  assert.equal(early.exec.length, 2);
  const later = recorder.samplesOf("p1", 11_500, WINDOW);
  assert.deepEqual(later.exec, [{ atMs: 9_000, ok: true }], "the event at 1000 is older than the window ending at 11500");
  assert.deepEqual(later.status, [{ atMs: 9_500, latencyMs: 12 }]);
  assert.deepEqual(later.probe, [{ atMs: 9_600, ok: false }]);
  assert.deepEqual(later.recoveries, [9_700]);
  assert.equal(recorder.samplesOf("p2", 11_500, WINDOW).exec.length, 1);
  assert.deepEqual(recorder.samplesOf("unknown", 1, WINDOW), { status: [], exec: [], probe: [], recoveries: [] });
  assert.deepEqual(recorder.sessionIds(), ["p1", "p2"]);
});

void test("each list of a session keeps only its newest MAX_EVENTS entries", () => {
  const recorder = new SliRecorder();
  for (let index = 0; index < MAX_EVENTS + 10; index += 1) {
    recorder.recordExec("p1", 1_000 + index, true);
  }
  const { exec } = recorder.samplesOf("p1", 1_000 + MAX_EVENTS + 10, 10 * MAX_EVENTS);
  assert.equal(exec.length, MAX_EVENTS);
  assert.equal(exec[0]?.atMs, 1_010, "the oldest ten were dropped");
});

void test("forgetting a session drops its events", () => {
  const recorder = new SliRecorder();
  recorder.recordRecovery("p1", 5);
  recorder.forget("p1");
  assert.deepEqual(recorder.sessionIds(), []);
  assert.deepEqual(recorder.samplesOf("p1", 6, WINDOW).recoveries, []);
});

void test("a scoped registry records exec outcomes per session and still counts them in the registry", () => {
  const metrics = registry();
  const recorder = new SliRecorder();
  const scoped = scopeMetrics(metrics, recorder, "p1", () => 5_000);
  scoped.recordTool("exec", "done", 3);
  scoped.recordTool("run_code", "failed", 3, "TOOL_TIMEOUT");
  scoped.recordTool("exec", "refused", 0, "TOOL_TIMEOUT");
  scoped.recordTool("exec", "refused", 0, "POLICY_DENIED");
  scoped.recordTool("exec", "refused", 0, "SHELL_NOT_ALLOWED");
  scoped.recordTool("exec", "refused", 0);
  scoped.recordTool("read", "failed", 1, "PATH_ESCAPE");
  assert.deepEqual(recorder.samplesOf("p1", 5_000, WINDOW).exec, [
    { atMs: 5_000, ok: true },
    { atMs: 5_000, ok: false },
    { atMs: 5_000, ok: false },
  ], "a policy refusal is the system working as configured; a read is not an exec");
  const counted = metrics.snapshot().toolCalls.reduce((sum, row) => sum + row.count, 0);
  assert.equal(counted, 7, "every call is counted by the registry as before");
});

void test("a scoped registry records status latency, and every recovery begun, per session", () => {
  const metrics = registry();
  const recorder = new SliRecorder();
  const scoped = scopeMetrics(metrics, recorder, "p1", () => 7_000);
  scoped.recordStatusLatency("p1", 42);
  scoped.recordReviveAttempt();
  scoped.recordReconcileAttempt();
  scoped.recordRefreshAttempt();
  scoped.recordReviveResult("success");
  const samples = recorder.samplesOf("p1", 7_000, WINDOW);
  assert.deepEqual(samples.status, [{ atMs: 7_000, latencyMs: 42 }]);
  assert.equal(samples.recoveries.length, 3, "only the begun recoveries count, not their results");
  const snapshot = metrics.snapshot();
  assert.equal(snapshot.statusLatency?.[0]?.calls, 1);
  assert.deepEqual(snapshot.revive, { attempts: 1, success: 1, failures: 0 });
  assert.deepEqual(snapshot.reconcile, { attempts: 1, success: 0, failures: 0 });
  assert.deepEqual(snapshot.refresh, { attempts: 1, success: 0, failures: 0 });
});

void test("two scopes keep two sessions' events apart", () => {
  const metrics = registry();
  const recorder = new SliRecorder();
  scopeMetrics(metrics, recorder, "p1", () => 1_000).recordTool("exec", "done", 1);
  scopeMetrics(metrics, recorder, "p2", () => 1_000).recordTool("exec", "failed", 1);
  assert.deepEqual(recorder.samplesOf("p1", 1_000, WINDOW).exec, [{ atMs: 1_000, ok: true }]);
  assert.deepEqual(recorder.samplesOf("p2", 1_000, WINDOW).exec, [{ atMs: 1_000, ok: false }]);
});
