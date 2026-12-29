// The per-session reader/writer lock of the control methods (method-locks.ts).

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { RealmError } from "../../src/core/errors.js";
import { CONTROL_TIMEOUT_MS } from "../../src/daemon/channel.js";
import { lockWaitMs, SessionAccessLocks } from "../../src/daemon/method-locks.js";

function held(): { readonly done: Promise<void>; readonly release: () => void } {
  let release: () => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { done, release };
}

void test("an exclusive request waits for its own session's calls only, and later shared requests wait behind it", async () => {
  const locks = new SessionAccessLocks();
  const order: string[] = [];
  const call = held();
  const first = locks.run("a", "shared", 1_000, async () => {
    await call.done;
    order.push("a:call");
  });
  const down = locks.run("a", "exclusive", 1_000, () => {
    order.push("a:down");
    return Promise.resolve();
  });
  const late = locks.run("a", "shared", 1_000, () => {
    order.push("a:late");
    return Promise.resolve();
  });
  await locks.run("b", "exclusive", 1_000, () => {
    order.push("b:down");
    return Promise.resolve();
  });
  assert.deepEqual(order, ["b:down"]);
  call.release();
  await Promise.all([first, down, late]);
  assert.deepEqual(order, ["b:down", "a:call", "a:down", "a:late"]);
  assert.equal(locks.isHeld("a"), false);
});

// The lock's timeout timer is unref'd, so a test that awaits it holds the loop open itself.
function holdEventLoop(t: TestContext): void {
  const keepAlive = setInterval(() => undefined, 1_000);
  t.after(() => {
    clearInterval(keepAlive);
  });
}

void test("a request not granted within its wait is TOOL_TIMEOUT, never runs, and no longer holds others back", async (t) => {
  holdEventLoop(t);
  const locks = new SessionAccessLocks();
  const call = held();
  const first = locks.run("a", "shared", 1_000, () => call.done);
  let ran = false;
  const down = locks.run("a", "exclusive", 5, () => {
    ran = true;
    return Promise.resolve();
  });
  const late = locks.run("a", "shared", 1_000, () => Promise.resolve("late"));
  await assert.rejects(down, (error: unknown) => error instanceof RealmError && error.code === "TOOL_TIMEOUT");
  assert.equal(await late, "late", "the shared request behind the abandoned one runs beside the first");
  call.release();
  await first;
  assert.equal(ran, false);
  assert.equal(locks.isHeld("a"), false);
});

void test("a locked method's wait leaves room for its handler and reply inside the client bound", () => {
  assert.equal(lockWaitMs("tool", CONTROL_TIMEOUT_MS.tool, 5_000), 5_000);
  assert.equal(lockWaitMs("snapshot-boundary", CONTROL_TIMEOUT_MS["snapshot-boundary"], 5_000), 115_000);
  assert.equal(lockWaitMs("rollback-execute", CONTROL_TIMEOUT_MS["rollback-execute"], 5_000), 295_000);
  assert.equal(lockWaitMs("verify-clean", CONTROL_TIMEOUT_MS["verify-clean"], 5_000), 475_000);
  assert.equal(lockWaitMs("tool", 100, 5_000), 0);
});
