// Hermetic proof of the scenario-10 restore: the gateway unit comes back, the driver unit comes back when it was active
// before the stop, and the restore returns only once the driver socket accepts connections and the driver has finished adopting. No real stack is touched.

import assert from "node:assert/strict";
import test from "node:test";
import { driverReadyInJournal, restoreStack, type RestorePlan, type UnitControl } from "../support/gateway-restore.js";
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
  assert.match(result.detail, /the socket wait expired/);
  assert.ok(clock.time() <= 60_000, `the wait ran ${String(clock.time())} ms, past the bound`);
});

void test("a socket that accepts while the driver is still adopting is not ready: the restore waits for the ready line", async () => {
  const clock = fakeClock();
  const readyAfterMs = 12_000;
  let polls = 0;
  const control = fakeControl([], [], () => {
    polls += 1;
    return Promise.resolve(clock.time() >= readyAfterMs);
  });
  const result = await restoreStack(control, plan(), { accepts: () => Promise.resolve(true), clock });
  assert.equal(result.ok, true, result.detail);
  assert.ok(clock.time() >= readyAfterMs, `the restore returned at ${String(clock.time())} ms, before the driver was ready`);
  assert.ok(polls > 1, "readiness must be polled until true");
});

void test("a driver that restarts once and is ready after 33 s is restored within the bound", async () => {
  const clock = fakeClock();
  const result = await restoreStack(fakeControl([], [], () => Promise.resolve(clock.time() >= 33_000)), plan(), { accepts: () => Promise.resolve(true), clock });
  assert.equal(result.ok, true, result.detail);
});

void test("a second restore after the driver is already ready returns ok: no marker can hide the earlier ready line", async () => {
  const journal = [`Started ${DRIVER} - the driver`, `realm compute driver realm listening on ${SOCKET}`].join("\n");
  const control = fakeControl([], [], (unit) => Promise.resolve(driverReadyInJournal(journal, unit, SOCKET)));
  const first = await restoreStack(control, plan(), { accepts: () => Promise.resolve(true), clock: fakeClock() });
  assert.equal(first.ok, true, first.detail);
  const second = await restoreStack(control, plan(), { accepts: () => Promise.resolve(true), clock: fakeClock() });
  assert.equal(second.ok, true, second.detail);
});

void test("driverReadyInJournal: started then listening on the same socket is ready", () => {
  const journal = [`Started ${DRIVER} - the driver`, "adoption adopted: container=abc", `realm compute driver realm listening on ${SOCKET}`].join("\n");
  assert.equal(driverReadyInJournal(journal, DRIVER, SOCKET), true);
});

void test("driverReadyInJournal: started with only watch polls after it is not ready", () => {
  const journal = [`Started ${DRIVER}`, "watch poll failed: code=REALM_NOT_ACTIVE", "watch poll failed: code=REALM_NOT_ACTIVE"].join("\n");
  assert.equal(driverReadyInJournal(journal, DRIVER, SOCKET), false);
});

void test("driverReadyInJournal: a listening line before the newest start (the restart case) is not ready", () => {
  const journal = [
    `Started ${DRIVER}`,
    `realm compute driver realm listening on ${SOCKET}`,
    "realm compute driver failed to start: OPENSHELL_START_FAILED cause=SCHEMA_INVALID",
    "Scheduled restart job, restart counter is at 1",
    `Started ${DRIVER}`,
    "adoption adopted: container=abc",
  ].join("\n");
  assert.equal(driverReadyInJournal(journal, DRIVER, SOCKET), false);
});

void test("driverReadyInJournal: the newest start followed by the newest listening line is ready", () => {
  const journal = [
    `Started ${DRIVER}`,
    "realm compute driver failed to start: OPENSHELL_START_FAILED cause=SCHEMA_INVALID",
    `Started ${DRIVER}`,
    `realm compute driver realm listening on ${SOCKET}`,
  ].join("\n");
  assert.equal(driverReadyInJournal(journal, DRIVER, SOCKET), true);
});

void test("driverReadyInJournal: a listening line for another socket path is not ready, and any socket counts when none is named", () => {
  const journal = [`Started ${DRIVER}`, "realm compute driver realm listening on /run/other.sock", "realm compute driver realm listening on /run/driver.sock.old"].join("\n");
  assert.equal(driverReadyInJournal(journal, DRIVER, SOCKET), false);
  assert.equal(driverReadyInJournal(journal, DRIVER, undefined), true);
});

void test("driverReadyInJournal: no start line is not ready", () => {
  assert.equal(driverReadyInJournal(`realm compute driver realm listening on ${SOCKET}`, DRIVER, SOCKET), false);
  assert.equal(driverReadyInJournal("", DRIVER, SOCKET), false);
});

void test("a driver that accepts connections but never becomes ready is not ok, within the bound", async () => {
  const clock = fakeClock();
  const result = await restoreStack(fakeControl([], [], () => Promise.resolve(false)), plan(), { accepts: () => Promise.resolve(true), clock });
  assert.equal(result.ok, false);
  assert.match(result.detail, /driver readiness wait failed: the ready-line wait expired/);
  assert.ok(clock.time() <= 60_000, `the wait ran ${String(clock.time())} ms, past the bound`);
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
