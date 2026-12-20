// Hermetic proof of the scenario-10 restore: the gateway unit comes back, the driver unit comes back when it was active
// before the stop, and the restore returns only once the driver socket accepts connections. No real stack is touched.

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

function fakeControl(started: string[], failing: readonly string[] = []): UnitControl {
  return {
    isActive: () => Promise.resolve(true),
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
  assert.match(result.detail, /did not accept connections/);
  assert.ok(clock.time() <= 30_000, `the wait ran ${String(clock.time())} ms, past the bound`);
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
  };
  const result = await restoreStack(control, plan(), { accepts: () => Promise.resolve(true), clock: fakeClock() });
  assert.equal(result.ok, false);
  assert.match(result.detail, /bus gone/);
});
