import { test } from "node:test";
import assert from "node:assert/strict";
import { makeRealmError } from "../../src/core/errors.js";
import type { ControlReply } from "../../src/daemon/channel.js";
import { runDataplaneControl, type DataplaneControlContext } from "../../src/daemon/dataplane-control.js";
import type { SwarmReceiver } from "../../src/daemon/swarm-receiver.js";
import type { DataplaneRequest } from "../../src/knowledge/dataplane-runtime.js";
import { realmSandboxName } from "../../src/runtime/openshell.js";

function recording(): { context: DataplaneControlContext; requests: DataplaneRequest[]; steps: unknown[][] } {
  const requests: DataplaneRequest[] = [];
  const steps: unknown[][] = [];
  const step = (...call: unknown[]): Promise<unknown> => {
    steps.push(call);
    return Promise.resolve(call[0]);
  };
  const swarm: SwarmReceiver = {
    announce: () => step("announce"),
    accept: (dispatchId, epoch) => step("accept", dispatchId, epoch),
    bind: (dispatchId, epoch, sandboxId) => step("bind", dispatchId, epoch, sandboxId),
    deliver: (dispatchId, epoch, result) => step("deliver", dispatchId, epoch, result),
  };
  const runtime = {
    control: (request: DataplaneRequest) => {
      requests.push(request);
      return Promise.resolve("ran");
    },
  };
  const context = { sessionId: "s1", workspaceRoot: "/work/p", handle: { runtime }, swarm } as unknown as DataplaneControlContext;
  return { context, requests, steps };
}

const codeOf = (reply: ControlReply): string | undefined => ("error" in reply ? reply.error.code : undefined);

void test("exec and service ops reach the runtime with only the checked members", async () => {
  const { context, requests } = recording();
  const frames: Record<string, unknown>[] = [
    { op: "exec-list" },
    { op: "service-list" },
    { op: "exec-pause", execId: "e1", seq: 1 },
    { op: "exec-resume", execId: "e1", seq: 2 },
    { op: "exec-stop", execId: "e1", seq: 3 },
    { op: "service-declare", name: "web.1", argv: ["serve"] },
    { op: "service-declare", name: "web", argv: ["serve", "-p"], port: 8080, restartBudget: 0, backoffSeconds: 300 },
    { op: "service-stop", name: "web" },
  ];
  for (const frame of frames) {
    assert.deepEqual(await runDataplaneControl(1, context, frame), { id: 1, result: "ran" });
  }
  assert.deepEqual(requests, [
    { op: "exec-list" },
    { op: "service-list" },
    { op: "exec-pause", execId: "e1", seq: 1 },
    { op: "exec-resume", execId: "e1", seq: 2 },
    { op: "exec-stop", execId: "e1", seq: 3 },
    { op: "service-declare", name: "web.1", argv: ["serve"], port: null },
    { op: "service-declare", name: "web", argv: ["serve", "-p"], port: 8080, restartBudget: 0, backoffSeconds: 300 },
    { op: "service-stop", name: "web" },
  ]);
});

void test("a malformed or unknown frame is refused before the runtime or the swarm sees it", async () => {
  const { context, requests, steps } = recording();
  const declare = { op: "service-declare", name: "web", argv: ["serve"] };
  const frames: unknown[] = [
    { op: "" },
    { op: "reboot" },
    { op: "exec-pause", execId: "", seq: 1 },
    { op: "exec-pause", execId: "x".repeat(129), seq: 1 },
    { op: "exec-pause", execId: "e1", seq: 0 },
    { op: "exec-pause", execId: "e1", seq: 1.5 },
    { ...declare, name: "a b" },
    { ...declare, argv: [] },
    { ...declare, argv: "serve" },
    { ...declare, argv: [""] },
    { ...declare, argv: [1] },
    { ...declare, port: 65_536 },
    { ...declare, restartBudget: 21 },
    { ...declare, backoffSeconds: 0 },
    { op: "swarm-accept", dispatchId: "d", epoch: 0 },
    { op: "swarm-accept", epoch: 1 },
    { op: "swarm-unknown", dispatchId: "d", epoch: 1 },
    { op: "swarm-return", dispatchId: "d", epoch: 1, summary: "s", evidence: [] },
  ];
  for (const frame of frames) {
    assert.equal(codeOf(await runDataplaneControl(2, context, frame)), "SCHEMA_INVALID", JSON.stringify(frame));
  }
  assert.deepEqual(requests, []);
  assert.deepEqual(steps, []);
});

void test("the swarm steps act on this session's sandbox and workspace, not on what the caller names", async () => {
  const { context, steps } = recording();
  await runDataplaneControl(1, context, { op: "swarm-accept", dispatchId: "d1", epoch: 1 });
  await runDataplaneControl(2, context, { op: "swarm-bind", dispatchId: "d1", epoch: 1, sandboxId: "other" });
  const reply = await runDataplaneControl(3, context, { op: "swarm-return", dispatchId: "d1", epoch: 1, summary: "done", evidence: ["file:a"], workspace: "/elsewhere" });
  assert.deepEqual(reply, { id: 3, result: "deliver" });
  assert.deepEqual(steps, [
    ["accept", "d1", 1],
    ["bind", "d1", 1, realmSandboxName("s1")],
    ["deliver", "d1", 1, { workspace: "/work/p", summary: "done", evidence: ["file:a"] }],
  ]);
});

void test("without a runtime, a swarm receiver or a data plane the op is POLICY_DENIED", async () => {
  const { context } = recording();
  const bare = { ...context, handle: {} };
  assert.equal(codeOf(await runDataplaneControl(1, bare, { op: "exec-list" })), "POLICY_DENIED");
  assert.equal(codeOf(await runDataplaneControl(1, context, "exec-list")), "POLICY_DENIED");
  assert.equal(codeOf(await runDataplaneControl(1, { ...context, swarm: undefined }, { op: "swarm-accept", dispatchId: "d", epoch: 1 })), "POLICY_DENIED");
  assert.equal(codeOf(await runDataplaneControl(1, context, { op: "fork" })), "POLICY_DENIED");
});

void test("fork, finish and export are the daemon's own ops, and their refusal is the reply's error", async () => {
  const { context, requests } = recording();
  const seen: unknown[] = [];
  const daemonOps = (params: unknown): Promise<unknown> => {
    seen.push(params);
    return seen.length === 1 ? Promise.resolve("started") : Promise.reject(makeRealmError("LOCK_CONFLICT"));
  };
  const withOps = { ...context, daemonOps };
  assert.deepEqual(await runDataplaneControl(1, withOps, { op: "fork" }), { id: 1, result: "started" });
  assert.equal(codeOf(await runDataplaneControl(2, withOps, { op: "export" })), "LOCK_CONFLICT");
  assert.deepEqual(seen, [{ op: "fork" }, { op: "export" }]);
  assert.deepEqual(requests, []);
});
