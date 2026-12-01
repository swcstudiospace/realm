import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MachineLifecycle,
  MACHINE_TRANSITIONS,
  isTransitionAllowed,
} from "../../src/machine/lifecycle.js";
import { MACHINE_STATES, type MachineState } from "../../src/machine/states.js";
import { TEARDOWN_TIMEOUT_MS as MACHINE_TEARDOWN_TIMEOUT_MS } from "../../src/machine/bounds.js";
import { TEARDOWN_TIMEOUT_MS as LIFECYCLE_TEARDOWN_TIMEOUT_MS } from "../../src/lifecycle/bounds.js";
import { SESSION_END_WORST_CASE_MS } from "../../src/runtime/teardown-stages.js";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";

// A refusal is exactly one catalogue code thrown as a RealmError; also check
// the retryable flag pinned in src/core/errors.ts for that code.
function throwsWithCode(
  action: () => unknown,
  code: ErrorCode,
  retryable: boolean,
): void {
  assert.throws(
    action,
    (error: unknown) =>
      error instanceof RealmError && error.code === code && error.retryable === retryable,
  );
}

// A controllable clock so window expiry is deterministic.
function makeClock(startAt = 0): { now: () => number; advance: (ms: number) => void } {
  let current = startAt;
  return { now: () => current, advance: (ms) => { current += ms; } };
}

const START_WINDOW_MS = 1_000;

function makeLifecycle(
  machineId = "machine-a",
  clock = makeClock(),
  reap: (machineId: string) => void = () => {},
): MachineLifecycle {
  return new MachineLifecycle(machineId, { reap, startWindowMs: START_WINDOW_MS, now: clock.now });
}

// Drive an instance to a state through legal edges only.
function driveTo(target: MachineState, clock = makeClock(), reap = () => {}): MachineLifecycle {
  const lifecycle = makeLifecycle("machine-a", clock, reap);
  if (target === "disabled") return lifecycle;
  lifecycle.start();
  if (target === "starting") return lifecycle;
  if (target === "failed-to-start") {
    clock.advance(START_WINDOW_MS);
    lifecycle.expireStartIfTimedOut();
    return lifecycle;
  }
  lifecycle.markReady();
  if (target === "ready") return lifecycle;
  if (target === "orphaned-reaped") {
    lifecycle.reap();
    return lifecycle;
  }
  lifecycle.beginStop();
  if (target === "stopping") return lifecycle;
  lifecycle.markStopped();
  return lifecycle;
}

void test("construction without a reap callback fails closed with SCHEMA_INVALID (U2)", () => {
  throwsWithCode(
    () => new MachineLifecycle("machine-a", { startWindowMs: 1_000 } as never),
    "SCHEMA_INVALID",
    false,
  );
  throwsWithCode(
    () => new MachineLifecycle("machine-a", { reap: "not-a-function", startWindowMs: 1_000 } as never),
    "SCHEMA_INVALID",
    false,
  );
});

void test("construction rejects an empty machine id and a non-positive start window (U2)", () => {
  throwsWithCode(() => new MachineLifecycle("", { reap: () => {}, startWindowMs: 1_000 }), "SCHEMA_INVALID", false);
  throwsWithCode(() => new MachineLifecycle("machine-a", { reap: () => {}, startWindowMs: 0 }), "SCHEMA_INVALID", false);
  throwsWithCode(() => new MachineLifecycle("machine-a", { reap: () => {}, startWindowMs: -5 }), "SCHEMA_INVALID", false);
  throwsWithCode(() => new MachineLifecycle("machine-a", { reap: () => {}, startWindowMs: 1.5 }), "SCHEMA_INVALID", false);
});

void test("the machine bounds module re-exports the single teardown bound, inventing no numbers (U2)", () => {
  assert.equal(MACHINE_TEARDOWN_TIMEOUT_MS, LIFECYCLE_TEARDOWN_TIMEOUT_MS);
  assert.equal(LIFECYCLE_TEARDOWN_TIMEOUT_MS, SESSION_END_WORST_CASE_MS + 3_000);
});

void test("the state set is exactly the seven frozen states (U2)", () => {
  assert.deepEqual([...MACHINE_STATES], [
    "disabled",
    "starting",
    "ready",
    "failed-to-start",
    "stopping",
    "stopped",
    "orphaned-reaped",
  ]);
});

void test("the ten legal edges are allowed and self-transitions are refused (U2)", () => {
  const legal: ReadonlyArray<readonly [MachineState, MachineState]> = [
    ["disabled", "starting"],
    ["starting", "ready"],
    ["starting", "failed-to-start"],
    ["ready", "stopping"],
    ["failed-to-start", "stopping"],
    ["stopping", "stopped"],
    ["starting", "orphaned-reaped"],
    ["ready", "orphaned-reaped"],
    ["failed-to-start", "orphaned-reaped"],
    ["stopping", "orphaned-reaped"],
  ];
  assert.equal(MACHINE_TRANSITIONS.length, 10);
  for (const [from, to] of legal) {
    assert.equal(isTransitionAllowed(from, to), true, `${from} -> ${to} must be allowed`);
  }
  for (const state of MACHINE_STATES) {
    assert.equal(isTransitionAllowed(state, state), false, `${state} -> ${state} must be refused`);
  }
  assert.equal(isTransitionAllowed("disabled", "ready"), false);
  assert.equal(isTransitionAllowed("failed-to-start", "disabled"), false);
  assert.equal(isTransitionAllowed("stopped", "disabled"), false);
});

void test("a fresh instance is disabled and its start is illegal while starting (U2)", () => {
  const lifecycle = makeLifecycle();
  assert.equal(lifecycle.current, "disabled");
  assert.deepEqual(lifecycle.snapshot(), { machineId: "machine-a", state: "disabled", failureCode: null });
  lifecycle.start();
  assert.equal(lifecycle.current, "starting");
  throwsWithCode(() => lifecycle.start(), "POLICY_DENIED", false);
});

void test("disabled -> starting -> ready, and assertReady passes only in ready (U2)", () => {
  const clock = makeClock();
  const lifecycle = makeLifecycle("machine-a", clock);
  throwsWithCode(() => { lifecycle.assertReady(); }, "REALM_NOT_ACTIVE", true);
  lifecycle.start();
  throwsWithCode(() => { lifecycle.assertReady(); }, "REALM_NOT_ACTIVE", true);
  assert.equal(lifecycle.current, "starting");
  lifecycle.markReady();
  assert.equal(lifecycle.current, "ready");
  lifecycle.assertReady();
});

void test("illegal transitions throw POLICY_DENIED and leave the state unchanged (U2)", () => {
  const lifecycle = makeLifecycle();
  throwsWithCode(() => lifecycle.markReady(), "POLICY_DENIED", false);
  throwsWithCode(() => lifecycle.stop(), "POLICY_DENIED", false);
  throwsWithCode(() => lifecycle.markStopped(), "POLICY_DENIED", false);
  throwsWithCode(() => lifecycle.reap(), "POLICY_DENIED", false);
  assert.equal(lifecycle.current, "disabled");
});

void test("markReady from a non-starting state throws POLICY_DENIED (U2)", () => {
  const lifecycle = driveTo("ready");
  throwsWithCode(() => lifecycle.markReady(), "POLICY_DENIED", false);
  assert.equal(lifecycle.current, "ready");
});

void test("start window expiry moves starting to failed-to-start with REALM_NOT_ACTIVE recorded (U2)", () => {
  const clock = makeClock();
  const lifecycle = makeLifecycle("machine-a", clock);
  lifecycle.start();
  assert.equal(lifecycle.expireStartIfTimedOut(), false);
  clock.advance(START_WINDOW_MS - 1);
  assert.equal(lifecycle.expireStartIfTimedOut(), false);
  assert.equal(lifecycle.current, "starting");
  clock.advance(1);
  assert.equal(lifecycle.expireStartIfTimedOut(), true);
  assert.equal(lifecycle.current, "failed-to-start");
  assert.deepEqual(lifecycle.snapshot(), {
    machineId: "machine-a",
    state: "failed-to-start",
    failureCode: "REALM_NOT_ACTIVE",
  });
  assert.equal(lifecycle.expireStartIfTimedOut(), false);
});

void test("no attach or exec is permitted in failed-to-start: assertReady is REALM_NOT_ACTIVE retryable (U2)", () => {
  const lifecycle = driveTo("failed-to-start");
  throwsWithCode(() => { lifecycle.assertReady(); }, "REALM_NOT_ACTIVE", true);
  assert.equal(lifecycle.current, "failed-to-start");
});

void test("markReady after the window expired fails to failed-to-start with REALM_NOT_ACTIVE (U2)", () => {
  const clock = makeClock();
  const lifecycle = makeLifecycle("machine-a", clock);
  lifecycle.start();
  clock.advance(START_WINDOW_MS);
  throwsWithCode(() => lifecycle.markReady(), "REALM_NOT_ACTIVE", true);
  assert.equal(lifecycle.current, "failed-to-start");
  assert.equal(lifecycle.snapshot().failureCode, "REALM_NOT_ACTIVE");
});

void test("assertReady past the window commits failed-to-start before refusing (U2)", () => {
  const clock = makeClock();
  const lifecycle = makeLifecycle("machine-a", clock);
  lifecycle.start();
  clock.advance(START_WINDOW_MS + 10);
  throwsWithCode(() => { lifecycle.assertReady(); }, "REALM_NOT_ACTIVE", true);
  assert.equal(lifecycle.current, "failed-to-start");
});

void test("a failed start stops only through stopping, never directly to disabled (U2)", () => {
  const lifecycle = driveTo("failed-to-start");
  assert.equal(isTransitionAllowed("failed-to-start", "disabled"), false);
  lifecycle.stop();
  assert.equal(lifecycle.current, "stopped");
});

void test("tree is reaped before markStopped commits, with the machine id passed through (U2)", () => {
  const order: string[] = [];
  const clock = makeClock();
  const lifecycle = makeLifecycle("machine-a", clock, (machineId) => {
    order.push(`reap:${machineId}:in:${lifecycle.current}`);
  });
  lifecycle.start();
  lifecycle.markReady();
  lifecycle.beginStop();
  assert.equal(lifecycle.current, "stopping");
  lifecycle.markStopped();
  order.push(`stopped:${lifecycle.current}`);
  assert.deepEqual(order, ["reap:machine-a:in:stopping", "stopped:stopped"]);
  assert.equal(lifecycle.current, "stopped");
});

void test("stop runs stopping -> stopped with exactly one reap (U2)", () => {
  const reaped: string[] = [];
  const clock = makeClock();
  const lifecycle = makeLifecycle("machine-a", clock, (machineId) => reaped.push(machineId));
  lifecycle.start();
  lifecycle.markReady();
  lifecycle.stop();
  assert.equal(lifecycle.current, "stopped");
  assert.deepEqual(reaped, ["machine-a"]);
});

void test("a throwing reap leaves the instance in stopping, and markStopped resumes (U2)", () => {
  const sentinel = new Error("reap failed");
  let fail = true;
  const clock = makeClock();
  const lifecycle = makeLifecycle("machine-a", clock, () => {
    if (fail) throw sentinel;
  });
  lifecycle.start();
  lifecycle.markReady();
  assert.throws(() => lifecycle.stop(), (error: unknown) => error === sentinel);
  assert.equal(lifecycle.current, "stopping");
  fail = false;
  lifecycle.markStopped();
  assert.equal(lifecycle.current, "stopped");
});

void test("teardown expiry stays in stopping with REALM_STOPPING and never reaps (U2)", () => {
  const reaped: string[] = [];
  const clock = makeClock();
  const lifecycle = makeLifecycle("machine-a", clock, (machineId) => reaped.push(machineId));
  lifecycle.start();
  lifecycle.markReady();
  lifecycle.beginStop();
  clock.advance(LIFECYCLE_TEARDOWN_TIMEOUT_MS + 1);
  throwsWithCode(() => lifecycle.markStopped(), "REALM_STOPPING", false);
  assert.equal(lifecycle.current, "stopping");
  assert.deepEqual(reaped, []);
});

void test("reap moves a live instance to orphaned-reaped via the callback (U2)", () => {
  for (const target of ["starting", "ready", "failed-to-start", "stopping"] as const) {
    const lifecycle = driveTo(target);
    lifecycle.reap();
    assert.equal(lifecycle.current, "orphaned-reaped", `reap from ${target}`);
    throwsWithCode(() => { lifecycle.assertReady(); }, "REALM_NOT_ACTIVE", true);
  }
});

void test("the orphan reap runs the tree callback before the state commits (U2)", () => {
  const order: string[] = [];
  const clock = makeClock();
  const lifecycle = makeLifecycle("machine-a", clock, (machineId) => {
    order.push(`reap:${machineId}:in:${lifecycle.current}`);
  });
  lifecycle.start();
  lifecycle.markReady();
  lifecycle.reap();
  order.push(`after:${lifecycle.current}`);
  assert.deepEqual(order, ["reap:machine-a:in:ready", "after:orphaned-reaped"]);
});

void test("reap from disabled, stopped or orphaned-reaped throws POLICY_DENIED (U2)", () => {
  const reapedCount = { count: 0 };
  const clock = makeClock();
  const disabled = makeLifecycle("machine-a", clock, () => { reapedCount.count += 1; });
  throwsWithCode(() => disabled.reap(), "POLICY_DENIED", false);
  const stopped = driveTo("stopped");
  throwsWithCode(() => stopped.reap(), "POLICY_DENIED", false);
  const orphaned = driveTo("orphaned-reaped");
  throwsWithCode(() => orphaned.reap(), "POLICY_DENIED", false);
  assert.equal(reapedCount.count, 0);
});

void test("orphaned-reaped is terminal: no start, stop or ready afterwards (U2)", () => {
  const lifecycle = driveTo("orphaned-reaped");
  throwsWithCode(() => lifecycle.start(), "POLICY_DENIED", false);
  throwsWithCode(() => lifecycle.stop(), "POLICY_DENIED", false);
  throwsWithCode(() => lifecycle.markStopped(), "POLICY_DENIED", false);
  assert.equal(lifecycle.current, "orphaned-reaped");
});

void test("two instances are isolated: progress and reaping never cross over (U2)", () => {
  const reapedA: string[] = [];
  const reapedB: string[] = [];
  const clockA = makeClock();
  const clockB = makeClock();
  const a = makeLifecycle("machine-a", clockA, (machineId) => reapedA.push(machineId));
  const b = makeLifecycle("machine-b", clockB, (machineId) => reapedB.push(machineId));
  a.start();
  a.markReady();
  assert.equal(b.current, "disabled");
  b.start();
  assert.equal(a.current, "ready");
  assert.equal(b.current, "starting");
  clockB.advance(START_WINDOW_MS);
  assert.equal(b.expireStartIfTimedOut(), true);
  assert.equal(a.current, "ready");
  a.stop();
  assert.equal(a.current, "stopped");
  assert.equal(b.current, "failed-to-start");
  assert.deepEqual(reapedA, ["machine-a"]);
  assert.deepEqual(reapedB, []);
  assert.deepEqual(a.snapshot(), { machineId: "machine-a", state: "stopped", failureCode: null });
  assert.deepEqual(b.snapshot(), {
    machineId: "machine-b",
    state: "failed-to-start",
    failureCode: "REALM_NOT_ACTIVE",
  });
});

void test("the clock is injectable through now and defaults to Date.now (U2)", () => {
  const lifecycle = new MachineLifecycle("machine-a", {
    reap: () => {},
    startWindowMs: START_WINDOW_MS,
  });
  lifecycle.start();
  lifecycle.markReady();
  assert.equal(lifecycle.current, "ready");
});
