// attach-latency-slo doctor item (Phase 61): informative and warn-only. The
// baseline is injected, so no filesystem is touched.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_LATENCY_BUDGET_MS,
  latencySloCheck,
  summarizeLatencies,
  type LatencyBaseline,
} from "../../src/doctor/latency-slo-check.js";

function baseline(overrides: Partial<LatencyBaseline> = {}): LatencyBaseline {
  return {
    version: 1,
    recordedAt: "2026-11-29T00:00:00.000Z",
    realmVersion: "0.10.0",
    cold: { count: 20, p50Ms: 41_000, p95Ms: 58_000 },
    warm: { count: 20, p50Ms: 900, p95Ms: 1_700 },
    budgetMs: { ...DEFAULT_LATENCY_BUDGET_MS },
    ...overrides,
  };
}

void test("summarizeLatencies reports nearest-rank p50/p95 and keeps the caller order", () => {
  const samples = [50, 10, 30, 20, 40];
  const summary = summarizeLatencies(samples);
  assert.equal(summary.count, 5);
  assert.equal(summary.p50Ms, 30);
  assert.equal(summary.p95Ms, 50);
  assert.deepEqual(samples, [50, 10, 30, 20, 40]);
});

void test("summarizeLatencies on no samples reports zeros, never NaN", () => {
  const summary = summarizeLatencies([]);
  assert.deepEqual(summary, { count: 0, p50Ms: 0, p95Ms: 0 });
});

void test("attach-latency-slo passes within budget and names both medians and p95s", async () => {
  const result = await latencySloCheck({
    stateDir: "state",
    readBaseline: () => Promise.resolve(baseline()),
  });
  assert.equal(result.id, "attach-latency-slo");
  assert.equal(result.status, "pass");
  assert.equal(result.fix, null);
  assert.match(result.detail, /cold p50 41000 ms, p95 58000 ms over 20 runs/);
  assert.match(result.detail, /warm p50 900 ms, p95 1700 ms over 20 runs/);
});

void test("attach-latency-slo warns, never fails, when the cold p95 is over budget", async () => {
  const result = await latencySloCheck({
    stateDir: "state",
    readBaseline: () => Promise.resolve(baseline({ cold: { count: 20, p50Ms: 41_000, p95Ms: 181_000 } })),
  });
  assert.equal(result.id, "attach-latency-slo");
  assert.equal(result.status, "warn");
  assert.match(result.detail, /over budget/);
  assert.ok(typeof result.fix === "string" && result.fix.length > 0);
});

void test("attach-latency-slo warns when no baseline is recorded", async () => {
  const result = await latencySloCheck({ stateDir: "state", readBaseline: () => Promise.resolve(null) });
  assert.equal(result.id, "attach-latency-slo");
  assert.equal(result.status, "warn");
  assert.match(result.detail, /no attach-latency baseline is recorded/);
});

void test("attach-latency-slo warns when the baseline cannot be read", async () => {
  const result = await latencySloCheck({
    stateDir: "state",
    readBaseline: () => Promise.reject(new Error("denied")),
  });
  assert.equal(result.id, "attach-latency-slo");
  assert.equal(result.status, "warn");
});
