import { test } from "node:test";
import assert from "node:assert/strict";
import { validate } from "../../src/contract/validate.js";

function loaded(input: unknown) {
  const result = validate("policy", input);
  assert.ok(result.ok, result.ok ? "" : result.error.detail);
  return result.value;
}

function refusal(input: unknown): string {
  const result = validate("policy", input);
  assert.ok(!result.ok, "the policy must be refused");
  assert.equal(result.error.code, "SCHEMA_INVALID");
  return result.error.detail;
}

void test("a policy without a health key loads with the defaults, self-healing off, so every existing policy keeps its meaning", () => {
  assert.equal(loaded({}).health?.heal.enabled, false);
  assert.equal(loaded({ workspaceRoots: ["/ws"] }).health?.windowMs, 3_600_000);
});

void test("an empty health key resolves to the documented defaults, self-healing off", () => {
  assert.deepEqual(loaded({ health: {} }).health, {
    windowMs: 3_600_000,
    burnThreshold: 2,
    targets: { statusP95Ms: 2000, execSuccessRatio: 0.99, probeSuccessRatio: 0.99, maxRecoveries: 3, startP95Ms: 60_000, maxWedges: 1, brokerSuccessRatio: 0.99 },
    heal: { enabled: false, sustainedEvaluations: 3, maxAttemptsPerWindow: 2, cooldownMs: 600_000 },
  });
});

void test("named members are kept and the rest take their defaults", () => {
  const health = loaded({
    health: { windowMs: 120_000, burnThreshold: 4.5, targets: { statusP95Ms: 500, maxRecoveries: 0 }, heal: { enabled: true, cooldownMs: 1_000 } },
  }).health;
  assert.deepEqual(health, {
    windowMs: 120_000,
    burnThreshold: 4.5,
    targets: { statusP95Ms: 500, execSuccessRatio: 0.99, probeSuccessRatio: 0.99, maxRecoveries: 0, startP95Ms: 60_000, maxWedges: 1, brokerSuccessRatio: 0.99 },
    heal: { enabled: true, sustainedEvaluations: 3, maxAttemptsPerWindow: 2, cooldownMs: 1_000 },
  });
});

void test("the bounds of every member are enforced, naming the key and never the value", () => {
  const cases: readonly (readonly [unknown, RegExp])[] = [
    [{ health: { windowMs: 59_999 } }, /\/health\/windowMs: below the minimum/],
    [{ health: { windowMs: 86_400_001 } }, /\/health\/windowMs: above the maximum/],
    [{ health: { windowMs: 60_000.5 } }, /\/health\/windowMs: wrong type/],
    [{ health: { burnThreshold: 1 } }, /\/health\/burnThreshold/],
    [{ health: { burnThreshold: 0.5 } }, /\/health\/burnThreshold/],
    [{ health: { burnThreshold: 1001 } }, /\/health\/burnThreshold: above the maximum/],
    [{ health: { targets: { execSuccessRatio: 1.01 } } }, /\/health\/targets\/execSuccessRatio: above the maximum/],
    [{ health: { targets: { probeSuccessRatio: -0.1 } } }, /\/health\/targets\/probeSuccessRatio: below the minimum/],
    [{ health: { targets: { statusP95Ms: 0 } } }, /\/health\/targets\/statusP95Ms: below the minimum/],
    [{ health: { targets: { statusP95Ms: 1.5 } } }, /\/health\/targets\/statusP95Ms: wrong type/],
    [{ health: { targets: { maxRecoveries: -1 } } }, /\/health\/targets\/maxRecoveries: below the minimum/],
    [{ health: { targets: { startP95Ms: 0 } } }, /\/health\/targets\/startP95Ms: below the minimum/],
    [{ health: { targets: { maxWedges: -1 } } }, /\/health\/targets\/maxWedges: below the minimum/],
    [{ health: { targets: { brokerSuccessRatio: 1.01 } } }, /\/health\/targets\/brokerSuccessRatio: above the maximum/],
    [{ health: { heal: { enabled: "yes" } } }, /\/health\/heal\/enabled: wrong type/],
    [{ health: { heal: { sustainedEvaluations: 0 } } }, /\/health\/heal\/sustainedEvaluations: below the minimum/],
    [{ health: { heal: { maxAttemptsPerWindow: 0 } } }, /\/health\/heal\/maxAttemptsPerWindow: below the minimum/],
    [{ health: { heal: { cooldownMs: 999 } } }, /\/health\/heal\/cooldownMs: below the minimum/],
  ];
  for (const [input, pattern] of cases) {
    assert.match(refusal(input), pattern, JSON.stringify(input));
  }
});

void test("an unknown key anywhere under health is refused, so a misspelt target is never silently ignored", () => {
  assert.match(refusal({ health: { windowMS: 60_000 } }), /unknown key/);
  assert.match(refusal({ health: { targets: { execSuccess: 0.9 } } }), /unknown key/);
  assert.match(refusal({ health: { heal: { enable: true } } }), /unknown key/);
  assert.match(refusal({ health: [] }), /wrong type/);
});
