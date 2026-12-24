import { test } from "node:test";
import assert from "node:assert/strict";
import { HealGovernor } from "../../src/health/heal-governor.js";
import { healthPolicy } from "../support/health-fixtures.js";

const WINDOW_MS = 100_000;

function governor(heal: Record<string, unknown> = {}): HealGovernor {
  const policy = healthPolicy({
    windowMs: WINDOW_MS,
    heal: { enabled: true, sustainedEvaluations: 3, maxAttemptsPerWindow: 2, cooldownMs: 10_000, ...heal },
  });
  return new HealGovernor(policy.heal, policy.windowMs);
}

void test("a burn must be sustained for the configured number of consecutive evaluations before an attempt", () => {
  const governed = governor();
  assert.deepEqual(governed.decide("p1", "burning", 0), { action: "wait", reason: "not-sustained" });
  assert.deepEqual(governed.decide("p1", "burning", 1_000), { action: "wait", reason: "not-sustained" });
  assert.deepEqual(governed.decide("p1", "burning", 2_000), { action: "attempt" });
});

void test("a verdict that is not burning ends the sustained run", () => {
  const governed = governor();
  governed.decide("p1", "burning", 0);
  governed.decide("p1", "burning", 1_000);
  assert.deepEqual(governed.decide("p1", "degraded", 2_000), { action: "wait", reason: "not-burning" });
  assert.deepEqual(governed.decide("p1", "burning", 3_000), { action: "wait", reason: "not-sustained" }, "the run starts over");
  assert.deepEqual(governed.decide("p1", "healthy", 4_000), { action: "wait", reason: "not-burning" });
});

void test("self-healing is off unless the policy turns it on, however long the burn", () => {
  const governed = governor({ enabled: false });
  for (let tick = 0; tick < 10; tick += 1) {
    assert.deepEqual(governed.decide("p1", "burning", tick * 1_000), { action: "skip", reason: "disabled" });
  }
});

void test("an attempt that is decided but not committed spends nothing", () => {
  const governed = governor();
  governed.decide("p1", "burning", 0);
  governed.decide("p1", "burning", 1);
  assert.deepEqual(governed.decide("p1", "burning", 2), { action: "attempt" });
  assert.deepEqual(governed.decide("p1", "burning", 3), { action: "attempt" }, "still due: nothing was committed");
  assert.equal(governed.attemptsInWindow("p1", 3), 0);
});

void test("after an attempt the cooldown is honoured, and a fresh sustained run is needed", () => {
  const governed = governor();
  for (const at of [0, 1_000, 2_000]) {
    governed.decide("p1", "burning", at);
  }
  governed.commit("p1", 2_000);
  assert.equal(governed.attemptsInWindow("p1", 2_000), 1);
  assert.deepEqual(governed.decide("p1", "burning", 3_000), { action: "wait", reason: "not-sustained" });
  assert.deepEqual(governed.decide("p1", "burning", 4_000), { action: "wait", reason: "not-sustained" });
  assert.deepEqual(governed.decide("p1", "burning", 5_000), { action: "skip", reason: "cooldown" }, "sustained again, but 3000 ms after the attempt");
  assert.deepEqual(governed.decide("p1", "burning", 11_999), { action: "skip", reason: "cooldown" });
  assert.deepEqual(governed.decide("p1", "burning", 12_000), { action: "attempt" }, "the cooldown is over exactly cooldownMs after the attempt");
});

void test("at most maxAttemptsPerWindow attempts in a rolling window, and the window reopens when the oldest ages out", () => {
  const governed = governor({ sustainedEvaluations: 1, cooldownMs: 1_000 });
  assert.deepEqual(governed.decide("p1", "burning", 0), { action: "attempt" });
  governed.commit("p1", 0);
  assert.deepEqual(governed.decide("p1", "burning", 5_000), { action: "attempt" });
  governed.commit("p1", 5_000);
  assert.deepEqual(governed.decide("p1", "burning", 10_000), { action: "skip", reason: "window-cap" });
  assert.deepEqual(governed.decide("p1", "burning", 99_999), { action: "skip", reason: "window-cap" });
  assert.equal(governed.attemptsInWindow("p1", 99_999), 2);
  assert.deepEqual(governed.decide("p1", "burning", 100_001), { action: "attempt" }, "the attempt at 0 is outside the window ending at 100001");
  assert.equal(governed.attemptsInWindow("p1", 100_001), 1);
});

void test("budgets are per session, and reset clears the run", () => {
  const governed = governor({ sustainedEvaluations: 2 });
  governed.decide("p1", "burning", 0);
  assert.deepEqual(governed.decide("p2", "burning", 0), { action: "wait", reason: "not-sustained" }, "p2 has its own run");
  governed.reset("p1");
  assert.deepEqual(governed.decide("p1", "burning", 1), { action: "wait", reason: "not-sustained" });
  assert.deepEqual(governed.decide("p1", "burning", 2), { action: "attempt" });
});

void test("the budget outlives the session: prune keeps attempts inside the window, so a recreate cannot reset the cap", () => {
  const governed = governor({ sustainedEvaluations: 1, cooldownMs: 1_000 });
  governed.commit("p1", 0);
  governed.commit("p1", 5_000);
  // The session is destroyed and brought up again: the monitor prunes, it does not forget.
  governed.prune(20_000);
  assert.equal(governed.attemptsInWindow("p1", 20_000), 2);
  assert.deepEqual(governed.decide("p1", "burning", 20_000), { action: "skip", reason: "window-cap" });
  governed.prune(100_001);
  assert.equal(governed.attemptsInWindow("p1", 100_001), 1, "the attempt at 0 aged out");
  governed.prune(105_001);
  assert.equal(governed.attemptsInWindow("p1", 105_001), 0, "nothing left inside the window");
  assert.deepEqual(governed.decide("p1", "burning", 105_001), { action: "attempt" });
});

void test("repeat failure escalates once, latches the heal off, and a healthy verdict re-arms it", () => {
  const governed = governor({ sustainedEvaluations: 1, cooldownMs: 1_000, maxAttemptsPerWindow: 2 });
  assert.deepEqual(governed.decide("p1", "burning", 0), { action: "attempt" });
  governed.commit("p1", 0);
  assert.equal(governed.recordResult("p1", false), false, "one failure is not a repeat");
  assert.deepEqual(governed.decide("p1", "burning", 2_000), { action: "attempt" });
  governed.commit("p1", 2_000);
  assert.equal(governed.recordResult("p1", false), true, "the second failure in a row escalates");
  assert.equal(governed.recordResult("p1", false), false, "only once");
  assert.deepEqual(governed.decide("p1", "burning", 9_000), { action: "skip", reason: "escalated" });
  assert.deepEqual(governed.decide("p1", "degraded", 10_000), { action: "wait", reason: "not-burning" });
  assert.deepEqual(governed.decide("p1", "burning", 11_000), { action: "skip", reason: "escalated" }, "degraded is not recovery");
  governed.decide("p1", "healthy", 12_000);
  assert.deepEqual(governed.decide("p1", "burning", 13_000), { action: "skip", reason: "window-cap" }, "re-armed, but the window cap still holds");
});

void test("a healed attempt ends the failure streak; the cap itself can escalate once", () => {
  const governed = governor({ sustainedEvaluations: 1, cooldownMs: 1_000, maxAttemptsPerWindow: 3 });
  governed.commit("p1", 0);
  assert.equal(governed.recordResult("p1", false), false);
  governed.commit("p1", 2_000);
  assert.equal(governed.recordResult("p1", true), false, "a healed attempt resets the streak");
  governed.commit("p1", 4_000);
  assert.equal(governed.recordResult("p1", false), false, "the streak starts over at one");
  assert.equal(governed.escalate("p1"), true);
  assert.equal(governed.escalate("p1"), false);
});
