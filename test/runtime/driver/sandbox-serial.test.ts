import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { makeRealmError, RealmError } from "../../../src/core/errors.js";
import { ComputeDriver } from "../../../src/runtime/driver/compute-driver.js";
import { SandboxSerial } from "../../../src/runtime/driver/sandbox-serial.js";
import { diskLifecycle, driverConfig, FakeLibpod, FakeRuntime, validSandbox, writeSandboxWorkspaceEntry } from "./fakes.js";

// Waits long enough for every continuation and file operation that is already under way to run.
function settleTicks(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 50);
  });
}

// A promise and the function that resolves it.
function gate(): { readonly open: () => void; readonly opened: Promise<void> } {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

void test("SandboxSerial runs the operations of one key in arrival order, each after the earlier one settled", async () => {
  const serial = new SandboxSerial();
  const events: string[] = [];
  const first = gate();
  const one = serial.run("a", 1000, async () => {
    events.push("one start");
    await first.opened;
    events.push("one end");
  });
  const two = serial.run("a", 1000, () => {
    events.push("two start");
    return Promise.resolve();
  });
  await settleTicks();
  assert.deepEqual(events, ["one start"]);
  first.open();
  await Promise.all([one, two]);
  assert.deepEqual(events, ["one start", "one end", "two start"]);
});

void test("SandboxSerial never makes one key wait for another", async () => {
  const serial = new SandboxSerial();
  const blocked = gate();
  const slow = serial.run("a", 1000, () => blocked.opened);
  assert.equal(await serial.run("b", 1000, () => Promise.resolve("b done")), "b done");
  blocked.open();
  await slow;
});

void test("SandboxSerial returns an operation's failure to its caller only: the next operation still runs", async () => {
  const serial = new SandboxSerial();
  const failing = serial.run("a", 1000, () => Promise.reject(makeRealmError("CLEANUP_FAILED")));
  const next = serial.run("a", 1000, () => Promise.resolve("ran"));
  await assert.rejects(failing, (error: unknown) => error instanceof RealmError && error.code === "CLEANUP_FAILED");
  assert.equal(await next, "ran");
});

void test("SandboxSerial gives up waiting with LOCK_CONFLICT without running the operation, and later operations still wait for the earlier one", async () => {
  const serial = new SandboxSerial();
  const held = gate();
  const events: string[] = [];
  const first = serial.run("a", 1000, async () => {
    await held.opened;
    events.push("first end");
  });
  const impatient = serial.run("a", 20, () => {
    events.push("impatient ran");
    return Promise.resolve();
  });
  await assert.rejects(impatient, (error: unknown) => error instanceof RealmError && error.code === "LOCK_CONFLICT");
  const third = serial.run("a", 1000, () => {
    events.push("third ran");
    return Promise.resolve();
  });
  await settleTicks();
  assert.deepEqual(events, [], "the third operation waits for the first, though the second gave up");
  held.open();
  await Promise.all([first, third]);
  assert.deepEqual(events, ["first end", "third ran"]);
});

void test("a create for a sandbox name waits for the delete that is still stopping the old sandbox's supervisor, and keeps the container it made", async () => {
  const libpod = new FakeLibpod();
  const config = driverConfig();
  const name = writeSandboxWorkspaceEntry(config, join(config.workspaceRoot, "project-a"));
  const lifecycle = await diskLifecycle(config, libpod);
  const runtime = new FakeRuntime();
  const driver = new ComputeDriver(config, { lifecycle, libpod, runtime });
  await driver.createSandbox(validSandbox({ name }));
  const [old] = runtime.supervisors;
  assert.ok(old !== undefined);

  // The old sandbox's container is gone (the daemon's startup removed it), and its supervisor does not exit until released, as the
  // live supervisor ignores SIGTERM for its grace period. The gateway has deleted its record, so it admits a create at once.
  libpod.containers.delete(name);
  const stopping = gate();
  old.stop = (): Promise<void> => stopping.opened;
  lifecycle.deletes.length = 0;
  lifecycle.creates.length = 0;
  const deleting = driver.deleteSandbox({ name });
  const creating = driver.createSandbox(validSandbox({ name }));
  await settleTicks();
  assert.equal(lifecycle.creates.length, 0, "the create must not start while the delete of the same name is in flight");

  stopping.open();
  await deleting;
  await creating;
  assert.equal(lifecycle.creates.length, 1, "the create runs once the delete has finished");
  assert.deepEqual(lifecycle.deletes, [name], "the delete removed the old sandbox once, and nothing removed the new one");
  assert.equal(libpod.containers.has(name), true, "the new sandbox's container is still there");
  assert.equal(runtime.supervisors.length, 2, "the new sandbox has its own supervisor");
});
