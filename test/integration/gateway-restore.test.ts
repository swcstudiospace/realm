// Hermetic proof of the scenario-10 restore: the gateway unit comes back, the driver unit comes back when it was active
// before the stop, and the restore returns only once the driver socket accepts connections and the driver has finished adopting. No real stack is touched.

import assert from "node:assert/strict";
import test from "node:test";
import { restoreStack, type RestorePlan, type UnitControl } from "../support/gateway-restore.js";
import type { PollClock } from "../support/production-live.js";

const GATEWAY = "gateway.service";
const DRIVER = "driver.service";
const SOCKET = "/run/driver.sock";

function plan(overrides: Partial<RestorePlan> = {}): RestorePlan {
  return { gatewayUnit: GATEWAY, driverUnit: DRIVER, driverWasActive: true, driverSocketPath: SOCKET, ...overrides };
}

// A fake clock whose sleep advances time, so a bound of 30 s costs no real time.
function fakeClock(): PollClock & { readonly time: () => number } {
  let now = 0;
  return {
    now: () => now,
    sleep: (ms) => {
      now += ms;
      return Promise.resolve();
    },
    time: () => now,
  };
}

function fakeControl(started: string[], failing: readonly string[] = [], driverReady: UnitControl["driverReady"] = () => Promise.resolve(true)): UnitControl {
  return {
    isActive: () => Promise.resolve(true),
    driverReady,
    start: (unit) => {
      started.push(unit);
      return Promise.resolve(!failing.includes(unit));
    },
  };
}

void test("the driver unit is started after the gateway when it was active before the stop", async () => {
  const started: string[] = [];
  const result = await restoreStack(fakeControl(started), plan(), { accepts: () => Promise.resolve(true), clock: fakeClock() });
  assert.equal(result.ok, true, result.detail);
  assert.deepEqual(started, [GATEWAY, DRIVER]);
});

void test("the driver unit is left alone when it was not active before the stop", async () => {
  const started: string[] = [];
  let dials = 0;
  const result = await restoreStack(fakeControl(started), plan({ driverWasActive: false }), {
    accepts: () => {
      dials += 1;
      return Promise.resolve(true);
    },
    clock: fakeClock(),
  });
  assert.equal(result.ok, true, result.detail);
  assert.deepEqual(started, [GATEWAY]);
  assert.equal(dials, 0);
});

void test("the restore returns ok only after the driver socket accepts", async () => {
  const clock = fakeClock();
  const acceptsAfterMs = 10_000;
  const result = await restoreStack(fakeControl([]), plan(), { accepts: () => Promise.resolve(clock.time() >= acceptsAfterMs), clock });
  assert.equal(result.ok, true, result.detail);
  assert.ok(clock.time() >= acceptsAfterMs, `the restore returned at ${String(clock.time())} ms, before the socket accepted`);
});

void test("a driver that never serves is not ok, within the bound", async () => {
  const clock = fakeClock();
  const result = await restoreStack(fakeControl([]), plan(), { accepts: () => Promise.resolve(false), clock });
  assert.equal(result.ok, false);
  assert.match(result.detail, /does not accept connections/);
  assert.ok(clock.time() <= 30_000, `the wait ran ${String(clock.time())} ms, past the bound`);
});

void test("a socket that accepts while the driver is still adopting is not ready: the restore waits for the ready line", async () => {
  const clock = fakeClock();
  const readyAfterMs = 12_000;
  const sinces: number[] = [];
  const control = fakeControl([], [], (_unit, since) => {
    sinces.push(since);
    return Promise.resolve(clock.time() >= readyAfterMs);
  });
  const result = await restoreStack(control, plan(), { accepts: () => Promise.resolve(true), clock, now: () => 1_700_000_005_500 });
  assert.equal(result.ok, true, result.detail);
  assert.ok(clock.time() >= readyAfterMs, `the restore returned at ${String(clock.time())} ms, before the driver was ready`);
  assert.ok(sinces.length > 1, "readiness must be polled until true");
  assert.ok(sinces.every((since) => since === 1_700_000_004), "the ready marker is taken once, a second before the driver start");
});

void test("a driver that accepts connections but never becomes ready is not ok, within the bound", async () => {
  const clock = fakeClock();
  const result = await restoreStack(fakeControl([], [], () => Promise.resolve(false)), plan(), { accepts: () => Promise.resolve(true), clock });
  assert.equal(result.ok, false);
  assert.match(result.detail, /driver readiness wait failed/);
  assert.ok(clock.time() <= 30_000, `the wait ran ${String(clock.time())} ms, past the bound`);
});

void test("readiness is not polled when the driver was not active or the gateway failed to start", async () => {
  let polls = 0;
  const counting: UnitControl["driverReady"] = () => {
    polls += 1;
    return Promise.resolve(true);
  };
  const idle = await restoreStack(fakeControl([], [], counting), plan({ driverWasActive: false }), { accepts: () => Promise.resolve(true), clock: fakeClock() });
  assert.equal(idle.ok, true, idle.detail);
  const failed = await restoreStack(fakeControl([], [GATEWAY], counting), plan(), { accepts: () => Promise.resolve(true), clock: fakeClock() });
  assert.equal(failed.ok, false);
  assert.equal(polls, 0);
});

void test("a readiness probe that throws gives a not-ok result and never rejects", async () => {
  const control = fakeControl([], [], () => Promise.reject(new Error("journal gone")));
  const result = await restoreStack(control, plan(), { accepts: () => Promise.resolve(true), clock: fakeClock() });
  assert.equal(result.ok, false);
  assert.match(result.detail, /journal gone/);
});

void test("a unit that fails to start is reported, and a second restore retries both units", async () => {
  const started: string[] = [];
  const first = await restoreStack(fakeControl(started, [DRIVER]), plan(), { accepts: () => Promise.resolve(true), clock: fakeClock() });
  assert.equal(first.ok, false);
  const second = await restoreStack(fakeControl(started), plan(), { accepts: () => Promise.resolve(true), clock: fakeClock() });
  assert.equal(second.ok, true, second.detail);
  assert.deepEqual(started, [GATEWAY, DRIVER, GATEWAY, DRIVER]);
});

void test("a control that throws gives a not-ok result and never rejects", async () => {
  const control: UnitControl = {
    isActive: () => Promise.resolve(true),
    start: () => Promise.reject(new Error("bus gone")),
    driverReady: () => Promise.resolve(true),
  };
  const result = await restoreStack(control, plan(), { accepts: () => Promise.resolve(true), clock: fakeClock() });
  assert.equal(result.ok, false);
  assert.match(result.detail, /bus gone/);
});
