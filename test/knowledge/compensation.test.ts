import { test } from "node:test";
import assert from "node:assert/strict";
import { createCompensatorRegistry } from "../../src/effects/compensators.js";
import { createCompensation } from "../../src/knowledge/compensation.js";
import { fakeDataplane, type FakeDataplane } from "../support/fake-dataplane.js";

const moves: Record<string, string> = { reach: "pending_undo", approve: "undoing", confirm: "undone", fail: "undo_failed" };

void test("Given a crash during compensation, When resumed, Then the compensator receives the same idempotency token.", async () => {
  const fake = fakeDataplane({
    create: (_feature, input) => ({ key: "s1:e", state: "recorded", data: input }),
    act: (record, action) => ({ ...record, state: moves[action] ?? record.state }),
  });
  await fake.client.create("CF-REALM-09", { callSeq: 3, effect: "publish", compensator: "unpublish", token: "t".repeat(64) });
  const seen: string[] = [];
  const registry = createCompensatorRegistry("/nonexistent");
  let crash = true;
  registry.register("unpublish", ({ token }) => {
    seen.push(token);
    // The first run never returns to the runner: the daemon dies under it.
    return crash ? new Promise<void>(() => {}) : Promise.resolve();
  });
  void createCompensation(fake.client, registry, "s1").compensate(1);
  await new Promise((resolve) => setImmediate(resolve));
  crash = false;
  await createCompensation(fake.client, registry, "s1").resume();
  assert.deepEqual(seen, ["t".repeat(64), "t".repeat(64)]);
  assert.equal(fake.records.get("s1:e")?.state, "undone");
});

async function journal(...effects: Record<string, unknown>[]): Promise<FakeDataplane> {
  const fake = fakeDataplane({
    create: (_feature, input) => ({ key: `s1:${String(input["callSeq"])}`, state: typeof input["state"] === "string" ? input["state"] : "recorded", data: input }),
    act: (record, action) => ({ ...record, state: moves[action] ?? record.state }),
  });
  for (const effect of effects) {
    await fake.client.create("CF-REALM-09", effect);
  }
  return fake;
}

const effect = (callSeq: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  callSeq,
  effect: `publish ${String(callSeq)}`,
  compensator: "unpublish",
  token: `token-${String(callSeq)}`,
  ...over,
});

void test("Given an effect nothing can undo, When rolling back, Then it and everything older is left alone.", async () => {
  const fake = await journal(effect(3), effect(2, { compensator: null }), effect(1));
  const registry = createCompensatorRegistry("/nonexistent");
  registry.register("unpublish", () => Promise.resolve());
  assert.deepEqual(await createCompensation(fake.client, registry, "s1").compensate(0), [{ callSeq: 3, effect: "publish 3", undone: true }]);
  assert.equal(fake.records.get("s1:1")?.state, "recorded");
});

void test("Given a compensator that is missing or fails, When rolling back, Then the failure is recorded and older effects wait.", async () => {
  const cases: readonly [(() => Promise<void>) | undefined, string][] = [
    [undefined, "no compensator is registered on this host"],
    [() => Promise.reject(new Error("x".repeat(600))), "x".repeat(500)],
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- a compensator is foreign code
    [() => Promise.reject("boom"), "the compensator failed"],
  ];
  for (const [run, why] of cases) {
    const fake = await journal(effect(2), effect(1));
    const registry = createCompensatorRegistry("/nonexistent");
    if (run !== undefined) {
      registry.register("unpublish", run);
    }
    assert.deepEqual(await createCompensation(fake.client, registry, "s1").compensate(0), [{ callSeq: 2, effect: "publish 2", undone: false }]);
    assert.deepEqual(fake.acts.at(-1), { key: "s1:2", action: "fail", input: { token: "token-2", why } });
    assert.equal(fake.records.get("s1:1")?.state, "recorded");
  }
});

void test("Given settled, vanished and malformed records, When rolling back, Then only a confirmed undo counts as undone.", async () => {
  const fake = await journal(effect(3, { state: "undone" }), effect(2, { state: "undoing", token: 5 }), effect(1));
  const client = {
    ...fake.client,
    query: () =>
      Promise.resolve({
        ok: true,
        result: { effects: ["s1:gone", "s1:3", "s1:2", "s1:1"].map((key) => ({ key, compensator: "unpublish" })) },
      }),
  };
  const compensation = createCompensation(client, createCompensatorRegistry("/nonexistent"), "s1");
  assert.deepEqual(await compensation.compensate(0), [
    { callSeq: 3, effect: "publish 3", undone: true },
    { callSeq: 2, effect: "publish 2", undone: false },
  ]);
  assert.deepEqual(fake.acts, []);
  const silent = createCompensation({ ...fake.client, query: () => Promise.resolve({ ok: true }) }, createCompensatorRegistry("/nonexistent"), "s1");
  assert.deepEqual(await silent.compensate(0), []);
});

void test("Given an undo still running, When resume reaches the same effect, Then the compensator runs once.", async () => {
  const fake = await journal(effect(1, { state: "undoing" }));
  const registry = createCompensatorRegistry("/nonexistent");
  let runs = 0;
  let finish: () => void = () => {};
  registry.register("unpublish", () => {
    runs += 1;
    return new Promise<void>((resolve) => {
      finish = resolve;
    });
  });
  const compensation = createCompensation(fake.client, registry, "s1");
  const rollback = compensation.compensate(0);
  await new Promise((resolve) => setImmediate(resolve));
  const resumed = compensation.resume();
  await new Promise((resolve) => setImmediate(resolve));
  finish();
  await Promise.all([rollback, resumed]);
  assert.equal(runs, 1);
});
