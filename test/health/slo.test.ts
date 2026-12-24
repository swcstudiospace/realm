import { test } from "node:test";
import assert from "node:assert/strict";
import { validate, type Policy } from "../../src/contract/validate.js";
import { evaluateHealth, healthPolicyOf, healthSummaryOf, type OutcomeSample, type SliSamples } from "../../src/health/slo.js";
import { healthPolicy } from "../support/health-fixtures.js";

// The documented constants, pinned as literals so the test does not read the module under test (docs/health-slos.md).
const MIN_SLI_SAMPLES = 5;
const BURN_RATE_CAP = 1000;
const SLI_IDS = ["status-latency", "exec-success", "probe-success", "recoveries", "start-latency", "wedges", "broker-success"] as const;
const DEFAULT_HEALTH_POLICY = {
  windowMs: 3_600_000,
  burnThreshold: 2,
  targets: { statusP95Ms: 2000, execSuccessRatio: 0.99, probeSuccessRatio: 0.99, maxRecoveries: 3, startP95Ms: 60_000, maxWedges: 1, brokerSuccessRatio: 0.99 },
  heal: { enabled: false, sustainedEvaluations: 3, maxAttemptsPerWindow: 2, cooldownMs: 600_000 },
};
const WINDOW_MS = 60_000;
const POLICY = healthPolicy({ windowMs: WINDOW_MS });
const NOW = 100_000;

const NONE: SliSamples = { status: [], exec: [], probe: [], recoveries: [], start: [], wedges: [], broker: [] };

// `bad` failures and `good` successes spread inside the window.
function outcomes(good: number, bad: number, atMs: number = NOW - 1000): readonly OutcomeSample[] {
  return [
    ...Array.from({ length: good }, () => ({ atMs, ok: true })),
    ...Array.from({ length: bad }, () => ({ atMs, ok: false })),
  ];
}

function reading(report: ReturnType<typeof evaluateHealth>, id: (typeof SLI_IDS)[number]) {
  const found = report.slis.find((sli) => sli.id === id);
  assert.ok(found, id);
  return found;
}

void test("an idle session is healthy with no burn, one reading per indicator in order", () => {
  const report = evaluateHealth(NONE, POLICY, NOW);
  assert.equal(report.verdict, "healthy");
  assert.equal(report.burnRate, 0);
  assert.equal(report.windowMs, WINDOW_MS);
  assert.equal(report.evaluatedAtMs, NOW);
  assert.deepEqual(report.slis.map((sli) => sli.id), [...SLI_IDS]);
  assert.equal(reading(report, "exec-success").value, null);
});

void test("exec: meeting the target exactly spends the whole budget and is still healthy (burn 1)", () => {
  const report = evaluateHealth({ ...NONE, exec: outcomes(99, 1) }, POLICY, NOW);
  assert.equal(reading(report, "exec-success").burnRate, 1);
  assert.equal(reading(report, "exec-success").value, 0.99);
  assert.equal(report.verdict, "healthy");
});

void test("exec: past the budget but under the burn threshold is degraded, with the burn rate of the failures", () => {
  // 2 failures in 150: 0.01333 against a budget of 0.01 is a burn of 1.333.
  const report = evaluateHealth({ ...NONE, exec: outcomes(148, 2) }, POLICY, NOW);
  assert.equal(reading(report, "exec-success").burnRate, 1.333);
  assert.equal(report.burnRate, 1.333);
  assert.equal(report.verdict, "degraded");
});

void test("exec: at or over the burn threshold is burning", () => {
  const report = evaluateHealth({ ...NONE, exec: outcomes(98, 2) }, POLICY, NOW);
  assert.equal(reading(report, "exec-success").burnRate, 2);
  assert.equal(report.verdict, "burning");
  const lenient = evaluateHealth({ ...NONE, exec: outcomes(98, 2) }, healthPolicy({ windowMs: WINDOW_MS, burnThreshold: 5 }), NOW);
  assert.equal(lenient.verdict, "degraded", "the threshold is the policy's");
});

void test("an indicator below the minimum sample count burns nothing, and burns at the minimum", () => {
  const few = evaluateHealth({ ...NONE, exec: outcomes(0, MIN_SLI_SAMPLES - 1) }, POLICY, NOW);
  assert.equal(few.verdict, "healthy");
  assert.equal(reading(few, "exec-success").burnRate, 0);
  assert.equal(reading(few, "exec-success").samples, MIN_SLI_SAMPLES - 1);
  const enough = evaluateHealth({ ...NONE, exec: outcomes(0, MIN_SLI_SAMPLES) }, POLICY, NOW);
  assert.equal(reading(enough, "exec-success").burnRate, 100);
  assert.equal(enough.verdict, "burning");
});

void test("a target of 1 has no budget: any failure burns at the cap", () => {
  const strict = healthPolicy({ windowMs: WINDOW_MS, targets: { execSuccessRatio: 1 } });
  const report = evaluateHealth({ ...NONE, exec: outcomes(99, 1) }, strict, NOW);
  assert.equal(reading(report, "exec-success").burnRate, BURN_RATE_CAP);
  assert.equal(evaluateHealth({ ...NONE, exec: outcomes(100, 0) }, strict, NOW).verdict, "healthy");
});

void test("probe: the liveness success ratio is judged against its own target", () => {
  const loose = healthPolicy({ windowMs: WINDOW_MS, targets: { probeSuccessRatio: 0.9 } });
  // 15 failures in 100 against a budget of 0.1 is a burn of 1.5.
  const report = evaluateHealth({ ...NONE, probe: outcomes(85, 15) }, loose, NOW);
  assert.equal(reading(report, "probe-success").burnRate, 1.5);
  assert.equal(report.verdict, "degraded");
  assert.equal(evaluateHealth({ ...NONE, probe: outcomes(85, 15) }, POLICY, NOW).verdict, "burning", "the default 0.99 target burns on the same data");
});

void test("status latency: a p95 target allows 5 percent of replies over it", () => {
  const status = (slow: number) => [
    ...Array.from({ length: 20 - slow }, () => ({ atMs: NOW - 10, latencyMs: 100 })),
    ...Array.from({ length: slow }, () => ({ atMs: NOW - 10, latencyMs: 3000 })),
  ];
  const one = evaluateHealth({ ...NONE, status: status(1) }, POLICY, NOW);
  assert.equal(reading(one, "status-latency").burnRate, 1, "1 slow reply in 20 is exactly the allowance");
  assert.equal(reading(one, "status-latency").value, 100, "the nearest-rank p95 of 20 replies is the 19th");
  assert.equal(one.verdict, "healthy");
  const two = evaluateHealth({ ...NONE, status: status(2) }, POLICY, NOW);
  assert.equal(reading(two, "status-latency").burnRate, 2);
  assert.equal(reading(two, "status-latency").value, 3000);
  assert.equal(reading(two, "status-latency").target, 2000);
  assert.equal(two.verdict, "burning");
});

void test("recoveries: the count against maxRecoveries", () => {
  const recoveries = (count: number) => ({ ...NONE, recoveries: Array.from({ length: count }, () => NOW - 5) });
  assert.equal(evaluateHealth(recoveries(3), POLICY, NOW).verdict, "healthy", "three of three allowed");
  const four = evaluateHealth(recoveries(4), POLICY, NOW);
  assert.equal(reading(four, "recoveries").burnRate, 1.333);
  assert.equal(four.verdict, "degraded");
  assert.equal(evaluateHealth(recoveries(6), POLICY, NOW).verdict, "burning");
  const none = healthPolicy({ windowMs: WINDOW_MS, targets: { maxRecoveries: 0 } });
  assert.equal(reading(evaluateHealth(recoveries(1), none, NOW), "recoveries").burnRate, BURN_RATE_CAP);
  assert.equal(evaluateHealth(recoveries(0), none, NOW).verdict, "healthy");
});

void test("start latency: the share of starts slower than startP95Ms against the 5 percent a p95 allows", () => {
  const starts = (slow: number) => [
    ...Array.from({ length: 20 - slow }, () => ({ atMs: NOW - 10, latencyMs: 5_000 })),
    ...Array.from({ length: slow }, () => ({ atMs: NOW - 10, latencyMs: 90_000 })),
  ];
  const one = evaluateHealth({ ...NONE, start: starts(1) }, POLICY, NOW);
  assert.equal(reading(one, "start-latency").burnRate, 1);
  assert.equal(reading(one, "start-latency").target, 60_000);
  assert.equal(one.verdict, "healthy");
  const two = evaluateHealth({ ...NONE, start: starts(2) }, POLICY, NOW);
  assert.equal(reading(two, "start-latency").burnRate, 2);
  assert.equal(reading(two, "start-latency").value, 90_000);
  assert.equal(two.verdict, "burning");
  assert.equal(reading(evaluateHealth({ ...NONE, start: Array.from({ length: 4 }, () => ({ atMs: NOW - 10, latencyMs: 90_000 })) }, POLICY, NOW), "start-latency").burnRate, 0, "fewer than 5 starts burn nothing");
});

void test("wedges: the count against maxWedges", () => {
  const wedges = (count: number) => ({ ...NONE, wedges: Array.from({ length: count }, () => NOW - 5) });
  assert.equal(evaluateHealth(wedges(1), POLICY, NOW).verdict, "healthy", "one of one allowed");
  const two = evaluateHealth(wedges(2), POLICY, NOW);
  assert.equal(reading(two, "wedges").burnRate, 2);
  assert.equal(two.verdict, "burning");
  const none = healthPolicy({ windowMs: WINDOW_MS, targets: { maxWedges: 0 } });
  assert.equal(reading(evaluateHealth(wedges(1), none, NOW), "wedges").burnRate, BURN_RATE_CAP);
});

void test("broker success: failed credential-source answers against 1 - brokerSuccessRatio", () => {
  const report = evaluateHealth({ ...NONE, broker: outcomes(98, 2) }, POLICY, NOW);
  assert.equal(reading(report, "broker-success").burnRate, 2);
  assert.equal(reading(report, "broker-success").value, 0.98);
  assert.equal(report.verdict, "burning");
  assert.equal(reading(evaluateHealth({ ...NONE, broker: outcomes(0, 4) }, POLICY, NOW), "broker-success").burnRate, 0, "too few requests to burn");
});

void test("the window is judged on the caller's clock and the report states the wall time it was made", () => {
  // Samples are stamped on a monotonic clock that has nothing to do with the wall: the window is judged on the former only.
  const report = evaluateHealth({ ...NONE, exec: outcomes(0, 10, 500) }, POLICY, 1_000, 1_766_000_000_000);
  assert.equal(report.verdict, "burning");
  assert.equal(report.evaluatedAtMs, 1_766_000_000_000);
  assert.equal(healthSummaryOf(report).evaluatedAt, new Date(1_766_000_000_000).toISOString());
});

void test("the verdict follows the worst indicator", () => {
  const report = evaluateHealth(
    { ...NONE, exec: outcomes(148, 2), probe: outcomes(100, 0), recoveries: Array.from({ length: 6 }, () => NOW - 1) },
    POLICY,
    NOW,
  );
  assert.equal(report.burnRate, 2);
  assert.equal(report.verdict, "burning");
});

void test("the window rolls over: old failures stop burning, and the boundary instant is outside the window", () => {
  const samples: SliSamples = {
    ...NONE,
    exec: [...outcomes(97, 0, 40_000), ...outcomes(0, 3, 1_000)],
  };
  assert.equal(evaluateHealth(samples, POLICY, 50_000).verdict, "burning", "the 3 failures at t=1000 are inside the window ending at 50000");
  assert.equal(evaluateHealth(samples, POLICY, 50_000).burnRate, 3);
  assert.equal(evaluateHealth(samples, POLICY, 61_000).verdict, "healthy", "a sample exactly one window old is out");
  assert.equal(evaluateHealth(samples, POLICY, 61_000).burnRate, 0);
  assert.equal(evaluateHealth(samples, POLICY, 60_999).verdict, "burning", "one millisecond earlier it is still in");
});

void test("samples from the future are not judged", () => {
  assert.equal(evaluateHealth({ ...NONE, exec: outcomes(0, 50, NOW + 1) }, POLICY, NOW).verdict, "healthy");
});

void test("the evaluator is pure: the same samples and time give the same report", () => {
  const samples: SliSamples = { ...NONE, exec: outcomes(97, 3) };
  assert.deepEqual(evaluateHealth(samples, POLICY, NOW), evaluateHealth(samples, POLICY, NOW));
});

void test("a policy with no health key judges by the defaults; a named one by its own", () => {
  const bare = validate("policy", {});
  assert.ok(bare.ok);
  assert.deepEqual(bare.value.health, DEFAULT_HEALTH_POLICY, "the schema fills the defaults of an absent key");
  assert.deepEqual(healthPolicyOf(bare.value), DEFAULT_HEALTH_POLICY);
  const hand: Policy = { mode: "fail-closed", workspaceRoots: [], credentialAllow: [], egressAllow: [], shellEnabled: false, startupBudgetMs: 1000, toolQueueMs: 1000 };
  assert.deepEqual(healthPolicyOf(hand), DEFAULT_HEALTH_POLICY, "a hand-built policy literal with none judges by the same defaults");
  assert.equal(healthPolicyOf(bare.value).heal.enabled, false, "self-healing is opt-in");
  const named = validate("policy", { health: { windowMs: 120_000 } });
  assert.ok(named.ok);
  assert.equal(healthPolicyOf(named.value).windowMs, 120_000);
  assert.deepEqual(healthPolicyOf(named.value).targets, DEFAULT_HEALTH_POLICY.targets, "the schema fills the members it was not given");
  assert.deepEqual(healthPolicyOf(named.value).heal, DEFAULT_HEALTH_POLICY.heal);
  assert.equal(healthPolicyOf(named.value).burnThreshold, DEFAULT_HEALTH_POLICY.burnThreshold);
});

void test("the summary is the additive status member", () => {
  const report = evaluateHealth({ ...NONE, exec: outcomes(98, 2) }, POLICY, NOW);
  assert.deepEqual(healthSummaryOf(report), {
    verdict: "burning",
    burnRate: 2,
    windowMs: WINDOW_MS,
    evaluatedAt: new Date(NOW).toISOString(),
  });
});
