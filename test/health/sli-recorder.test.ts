import { test } from "node:test";
import assert from "node:assert/strict";
import { createMetrics } from "../../src/observe/metrics.js";
import { scopeMetrics, SliRecorder } from "../../src/health/sli-recorder.js";

const WINDOW = 10_000;
// A small bound of one event list, injected so the thinning is reached with few events.
const MAX_EVENTS = 100;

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
  assert.deepEqual(recorder.samplesOf("unknown", 1, WINDOW), { status: [], exec: [], probe: [], recoveries: [], start: [], wedges: [], broker: [] });
  assert.deepEqual(recorder.sessionIds(), ["p1", "p2"]);
});

void test("a flood of good events cannot evict a failure inside the window: lists are thinned, never truncated at the oldest end", () => {
  const recorder = new SliRecorder({ maxEvents: MAX_EVENTS });
  recorder.recordExec("p1", 1_000, false);
  recorder.recordProbe("p1", 1_000, false);
  recorder.recordBroker("p1", 1_000, false);
  recorder.recordStatus("p1", 1_000, 9_000);
  recorder.recordStart("p1", 1_000, 120_000);
  for (let index = 0; index < 20 * MAX_EVENTS; index += 1) {
    const at = 1_001 + index;
    recorder.recordExec("p1", at, true);
    recorder.recordProbe("p1", at, true);
    recorder.recordBroker("p1", at, true);
    recorder.recordStatus("p1", at, 5);
    recorder.recordStart("p1", at, 5);
  }
  const samples = recorder.samplesOf("p1", 1_001 + 20 * MAX_EVENTS, 100 * MAX_EVENTS);
  assert.ok(samples.exec.some((sample) => !sample.ok && sample.atMs === 1_000), "the oldest failed exec survived");
  assert.ok(samples.probe.some((sample) => !sample.ok), "the failed probe survived");
  assert.ok(samples.broker.some((sample) => !sample.ok), "the failed broker request survived");
  assert.ok(samples.status.some((sample) => sample.latencyMs === 9_000), "the slow status reply survived");
  assert.ok(samples.start.some((sample) => sample.latencyMs === 120_000), "the slow start survived");
  assert.ok(samples.exec.length <= 2 * MAX_EVENTS, "memory stays bounded");
  assert.ok(samples.exec.filter((sample) => sample.ok).length > 0, "ordinary events are thinned, not emptied");
});

void test("a list made only of events that burn is cut at twice the bound, the last resort", () => {
  const recorder = new SliRecorder({ maxEvents: MAX_EVENTS });
  for (let index = 0; index < 5 * MAX_EVENTS; index += 1) {
    recorder.recordWedge("p1", 1_000 + index);
  }
  const { wedges } = recorder.samplesOf("p1", 1_000 + 5 * MAX_EVENTS, 100 * MAX_EVENTS);
  assert.equal(wedges.length, 2 * MAX_EVENTS);
  assert.equal(wedges.at(-1), 1_000 + 5 * MAX_EVENTS - 1, "the newest are kept");
});

void test("prune ages events out of the window and forgets only a session with none left", () => {
  const recorder = new SliRecorder();
  recorder.recordExec("old", 1_000, false);
  recorder.recordWedge("live", 9_000);
  recorder.recordWedge("live", 1_000);
  recorder.prune(11_500, WINDOW);
  assert.deepEqual(recorder.sessionIds(), ["live"], "a session whose events all aged out is gone");
  assert.deepEqual(recorder.samplesOf("live", 11_500, WINDOW).wedges, [9_000]);
});

void test("a session's history is not tied to its registry entry: events recorded before a recreate are still there after it", () => {
  const recorder = new SliRecorder();
  recorder.recordWedge("p1", 2_000);
  // Nothing forgets a session by absence; only prune ages events out, and the wedge is inside the window.
  recorder.prune(5_000, WINDOW);
  recorder.recordWedge("p1", 6_000);
  assert.deepEqual(recorder.samplesOf("p1", 6_000, WINDOW).wedges, [2_000, 6_000]);
});

void test("start, wedge and broker events are recorded per session", () => {
  const recorder = new SliRecorder();
  recorder.recordStart("p1", 100, 7);
  recorder.recordWedge("p1", 200);
  recorder.recordBroker("p1", 300, true);
  recorder.recordBroker("p2", 300, false);
  const samples = recorder.samplesOf("p1", 400, WINDOW);
  assert.deepEqual(samples.start, [{ atMs: 100, latencyMs: 7 }]);
  assert.deepEqual(samples.wedges, [200]);
  assert.deepEqual(samples.broker, [{ atMs: 300, ok: true }]);
  assert.deepEqual(recorder.samplesOf("p2", 400, WINDOW).broker, [{ atMs: 300, ok: false }]);
});

void test("a scoped registry records exec outcomes per session and still counts them in the registry", () => {
  const metrics = registry();
  const recorder = new SliRecorder();
  const scoped = scopeMetrics(metrics, recorder, "p1", () => 5_000);
  scoped.recordTool("exec", "done", 3);
  scoped.recordTool("run_code", "failed", 3, "TOOL_TIMEOUT");
  scoped.recordTool("exec", "refused", 0, "AGENTOS_CRASH_LOOP");
  scoped.recordTool("exec", "refused", 28_500, "TOOL_TIMEOUT");
  scoped.recordTool("exec", "refused", 0, "POLICY_DENIED");
  scoped.recordTool("exec", "refused", 0, "SHELL_NOT_ALLOWED");
  scoped.recordTool("exec", "refused", 0);
  scoped.recordTool("read", "failed", 1, "PATH_ESCAPE");
  assert.deepEqual(recorder.samplesOf("p1", 5_000, WINDOW).exec, [
    { atMs: 5_000, ok: true },
    { atMs: 5_000, ok: false },
    { atMs: 5_000, ok: false },
  ], "a policy refusal is the system working as configured, a command that outlived its deadline is not a service fault, and a read is not an exec");
  const counted = metrics.snapshot().toolCalls.reduce((sum, row) => sum + row.count, 0);
  assert.equal(counted, 8, "every call is counted by the registry as before");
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

void test("thinning keeps the share of failed calls", () => {
  const recorder = new SliRecorder({ maxEvents: MAX_EVENTS });
  for (let index = 0; index < 100 * MAX_EVENTS; index += 1) {
    recorder.recordExec("p1", index, index % 10 !== 0);
  }
  const { exec } = recorder.samplesOf("p1", 100 * MAX_EVENTS, 1_000 * MAX_EVENTS);
  const share = exec.filter((sample) => !sample.ok).length / exec.length;
  assert.ok(share > 0.05 && share < 0.15, `failed share ${String(share)}`);
});
