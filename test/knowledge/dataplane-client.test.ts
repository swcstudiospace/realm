import { test } from "node:test";
import assert from "node:assert/strict";
import { RealmError } from "../../src/core/errors.js";
import { createDataplaneClient, recordOf } from "../../src/knowledge/dataplane-client.js";
import { substrateServer } from "./substrate-server.js";

const stored = { key: "s1:k", state: "running", data: {} };

const refusedWith =
  (code: string) =>
  (error: unknown): boolean =>
    error instanceof RealmError && error.code === code;

void test("each client call reaches its substrate tool with the arguments it was given", async (t) => {
  const { config, calls } = await substrateServer(t, () => ({ ok: true, record: stored }));
  const client = createDataplaneClient(config);
  assert.deepEqual(recordOf(await client.create("F", { a: 1 })), stored);
  await client.act("F", "s1:k", "go");
  await client.act("F", "s1:k", "go", { b: 2 });
  assert.deepEqual(await client.get("F", "s1:k"), stored);
  assert.deepEqual(await client.list("F", {}), []);
  await client.list("F", { state: "running", keyPrefix: "s1:" });
  await client.query("F", "plan", { c: 3 });
  await client.emit("s1", "note", "hello", { d: 4 });
  assert.deepEqual(
    calls.map((call) => [call.name, call.args]),
    [
      ["dataplane_act", { feature: "F", action: "create", input: { a: 1 } }],
      ["dataplane_act", { feature: "F", key: "s1:k", action: "go", input: {} }],
      ["dataplane_act", { feature: "F", key: "s1:k", action: "go", input: { b: 2 } }],
      ["dataplane_get", { feature: "F", key: "s1:k" }],
      ["dataplane_get", { feature: "F", limit: 500 }],
      ["dataplane_get", { feature: "F", state: "running", key_prefix: "s1:", limit: 500 }],
      ["dataplane_query", { feature: "F", query: "plan", input: { c: 3 } }],
      ["events_emit", { kind: "note", summary: "hello", session_id: "s1", payload: { d: 4 } }],
    ],
  );
});

void test("a refused list, a reply without a verdict and a failed event are errors, never empty results", async (t) => {
  let answer: unknown = { ok: false, code: "dataplane.refused" };
  const { config } = await substrateServer(t, () => answer);
  const client = createDataplaneClient(config);
  await assert.rejects(client.list("F", {}), refusedWith("POLICY_DENIED"));
  for (const nonsense of ["down", [1], { record: stored }]) {
    answer = nonsense;
    await assert.rejects(client.get("F", "s1:k"), refusedWith("REALM_NOT_ACTIVE"));
  }
  answer = { isError: true, content: [] };
  await assert.rejects(client.emit("s1", "note", "hello", {}), refusedWith("REALM_NOT_ACTIVE"));
});

void test("only a successful reply that carries a record yields one", () => {
  assert.throws(() => recordOf({ ok: false, record: stored }), refusedWith("POLICY_DENIED"));
  assert.throws(() => recordOf({ ok: true }), refusedWith("POLICY_DENIED"));
});
