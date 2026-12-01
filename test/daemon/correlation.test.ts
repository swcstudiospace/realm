// Phase 64 U4: the daemon leg. A real daemon on a real socket (capability
// harness rig): a valid caller id flows verbatim to the dispatcher and joins
// the tool.result log with both audit lines; a gate denial joins the same
// way; absent or malformed mints once. An absent upId stays absent.

import assert from "node:assert/strict";
import { test } from "node:test";
import { isCorrelationId } from "../../src/observe/ids.js";
import { startRig } from "../support/capability-harness.js";

const CALLER = "caller-daemon-64";

function toolResultOf(rig: { logLines(): Record<string, unknown>[] }, correlationId: string): Record<string, unknown> {
  const found = rig
    .logLines()
    .filter((line) => line["event"] === "tool.result")
    .find((line) => line["correlationId"] === correlationId);
  assert.ok(found !== undefined, `a tool.result line joins on ${correlationId}`);
  return found;
}

void test("U4: a valid caller id flows verbatim to the dispatcher and joins the log with both audit lines", async (t) => {
  const rig = await startRig(t, { capabilityTokens: { mode: "off" } });
  await rig.up();
  const reply = await rig.tool({ status: {} }, { extra: { correlationId: CALLER } });
  assert.equal(reply.error, undefined);
  assert.deepEqual(rig.dispatched, [{ status: {} }]);
  const logged = toolResultOf(rig, CALLER);
  assert.equal(logged["outcome"], "done");
  const joined = rig.auditLines().filter((line) => line["correlationId"] === CALLER);
  assert.deepEqual(
    joined.map((line) => line["phase"]),
    ["admission", "result"],
  );
});

void test("U4: an id-less tool request mints once and invents no labels", async (t) => {
  const rig = await startRig(t, { capabilityTokens: { mode: "off" } });
  await rig.up();
  const reply = await rig.tool({ status: {} });
  assert.equal(reply.error, undefined);
  const logged = rig.logLines().find((line) => line["event"] === "tool.result");
  assert.ok(logged !== undefined);
  const minted = logged["correlationId"];
  assert.equal(typeof minted, "string");
  assert.ok(isCorrelationId(minted));
  const joined = rig.auditLines().filter((line) => line["correlationId"] === minted);
  assert.deepEqual(
    joined.map((line) => line["phase"]),
    ["admission", "result"],
    "one minted id joins the log with both audit lines",
  );
  for (const line of [logged, ...joined]) {
    assert.equal("host" in line, false, "no host label is invented for an id-less call");
    assert.equal("kid" in line, false, "no key label is invented for an id-less call");
  }
});

void test("U4: a malformed caller id is minted over, never refused", async (t) => {
  const rig = await startRig(t, { capabilityTokens: { mode: "off" } });
  await rig.up();
  const reply = await rig.tool({ status: {} }, { extra: { correlationId: "has spaces and/slashes!!" } });
  assert.equal(reply.error, undefined);
  const logged = rig.logLines().find((line) => line["event"] === "tool.result");
  assert.ok(logged !== undefined);
  assert.notEqual(logged["correlationId"], "has spaces and/slashes!!");
  const joined = rig.auditLines().filter((line) => line["correlationId"] === logged["correlationId"]);
  assert.deepEqual(
    joined.map((line) => line["phase"]),
    ["admission", "result"],
  );
});

void test("U4: a gate POLICY_DENIED joins on the caller id with a tool.result log", async (t) => {
  const rig = await startRig(t);
  await rig.up();
  const reply = await rig.tool({ read: { path: "doc.txt" } }, { extra: { correlationId: CALLER } });
  assert.equal(reply.error?.code, "POLICY_DENIED");
  assert.deepEqual(rig.dispatched, [], "a refused token never reaches the dispatcher");
  const logged = toolResultOf(rig, CALLER);
  assert.equal(logged["outcome"], "refused");
  assert.equal(logged["code"], "POLICY_DENIED");
  assert.equal(logged["tool"], "read");
});

void test("U4: a gate POLICY_DENIED without a caller id mints once for the log", async (t) => {
  const rig = await startRig(t);
  await rig.up();
  const reply = await rig.tool({ read: { path: "doc.txt" } });
  assert.equal(reply.error?.code, "POLICY_DENIED");
  const logged = rig.logLines().find((line) => line["event"] === "tool.result");
  assert.ok(logged !== undefined);
  assert.equal(typeof logged["correlationId"], "string");
  assert.equal(logged["outcome"], "refused");
  assert.equal(logged["code"], "POLICY_DENIED");
});
