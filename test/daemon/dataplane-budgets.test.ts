import { test } from "node:test";
import assert from "node:assert/strict";
import { createBudgetGate } from "../../src/budgets/gate.js";
import { createBudgetExtensions } from "../../src/daemon/dataplane-budgets.js";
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
