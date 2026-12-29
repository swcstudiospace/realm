import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { createBudgetGate } from "../../src/budgets/gate.js";
import { createBudgetExtensions } from "../../src/daemon/dataplane-budgets.js";
import { makeRealmError } from "../../src/core/errors.js";
import { fakeDataplane } from "../support/fake-dataplane.js";

void test("a refusal asks for one extension, and the grant is applied once without undoing a later tightening", async () => {
  const fake = fakeDataplane({
    create: (_feature, input) => ({ key: `s1:${String(input["limitEpoch"])}`, state: "open", data: { ...input, newLimit: null } }),
    act: (record) => ({ ...record, state: "applied" }),
  });
  const gate = createBudgetGate({ budgets: { writeBytesPerMin: 4096, diskMb: 10, softRatio: 0.8 }, reporter: { report: () => {}, forecast: () => {} } });
  const extensions = createBudgetExtensions(fake.client, "/unused");
  gate.observeDisk(11 * 1024 * 1024);
  await extensions.tick("s1", gate);
  await extensions.tick("s1", gate);
  assert.equal(fake.records.size, 1);
  const asked = fake.records.get("s1:0");
  assert.ok(asked);
  assert.equal(asked.data["requested"], 5);

  fake.records.set("s1:0", { ...asked, state: "granted", data: { ...asked.data, newLimit: 15 } });
  await extensions.tick("s1", gate);
  assert.equal(gate.budgets.diskMb, 15);
  assert.deepEqual(fake.acts.map((act) => act.action), ["apply"]);
  gate.tighten({ diskMb: 12 });
  await extensions.tick("s1", gate);
  assert.equal(gate.budgets.diskMb, 12);
});

void test("spare disk and one longest exec deadline per idle core are declared for this host", async () => {
  const fake = fakeDataplane({ create: (_feature, input) => ({ key: "k", state: "open", data: input }), act: () => undefined });
  await createBudgetExtensions(fake.client, "/unused", () => Promise.resolve({ diskMb: 500, idleCores: 2 })).declareCapacity();
  assert.deepEqual(fake.emitted.map((event) => [event.payload["resource"], event.payload["available"]]), [["disk", 500], ["exec", 56_000]]);
  const host = fake.emitted[0]?.sessionId ?? "";
  assert.match(host, /^realm-host:h-[0-9a-f]{16}$/);

  // The default reading measures this host.
  await createBudgetExtensions(fake.client, tmpdir()).declareCapacity();
  for (const event of fake.emitted.slice(2)) {
    const available = event.payload["available"];
    assert.ok(typeof available === "number" && Number.isInteger(available) && available >= 0);
  }
  assert.equal(fake.emitted.length, 4);
});

void test("no extension is asked for past a limit's range, and a grant for an unlimited dimension is ignored", async () => {
  const fake = fakeDataplane({ create: (_feature, input) => ({ key: "s1:new", state: "open", data: input }), act: () => undefined });
  fake.records.set("s1:disk", { key: "s1:disk", state: "granted", data: { resource: "disk", newLimit: 99 } });
  fake.records.set("s1:denied", { key: "s1:denied", state: "denied", data: { resource: "exec", newLimit: 99_000 } });
  const gate = createBudgetGate({ budgets: { execWallMs: 28_000, softRatio: 0.8 }, reporter: { report: () => {}, forecast: () => {} } });
  await assert.rejects(gate.runExec(60_000, () => Promise.reject(makeRealmError("TOOL_TIMEOUT"))));
  await createBudgetExtensions(fake.client, "/unused").tick("s1", gate);
  assert.equal(fake.records.size, 2);
  assert.deepEqual(fake.acts, []);
  assert.equal(gate.budgets.diskMb, undefined);
  assert.equal(gate.budgets.execWallMs, 28_000);
});
