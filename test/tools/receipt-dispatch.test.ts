import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createEventBus } from "../../src/core/events.js";
import { createReceiptSink } from "../../src/knowledge/receipts.js";
import { gateMutation } from "../../src/lifecycle/mutation-gate.js";
import { ToolDispatcher, type ToolDispatcherDeps } from "../../src/tools/dispatch.js";
import { substrateServer } from "../knowledge/substrate-server.js";
import { ADVISORY, SESSION, makeHarness, type Harness } from "../support/fake-tools.js";

const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function dispatcherOn(h: Harness, receipts: NonNullable<ToolDispatcherDeps["receipts"]>): ToolDispatcher {
  return new ToolDispatcher({
    sessionId: SESSION,
    boundRoot: h.root,
    policy: ADVISORY,
    controller: {
      events: createEventBus(),
      snapshot: () => h.machine.snapshot(),
      mutationGate: () => gateMutation(ADVISORY, h.machine.snapshot().state),
      create: () => Promise.resolve(h.machine.snapshot()),
    },
    locks: h.locks,
    stateDir: h.stateDir,
    runOpenShell: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "", truncated: false }),
    receipts,
  });
}

async function sinkOn(t: TestContext, answer: () => unknown = () => ({ stored: true })) {
  const server = await substrateServer(t, answer);
  const reports: string[] = [];
  const sink = createReceiptSink(server.config, (line) => reports.push(line));
  const payloads = (): Record<string, unknown>[] => server.calls.map((call) => call.args["payload"] as Record<string, unknown>);
  return { sink, reports, payloads, calls: server.calls };
}

void test("CDP-158-05: a completed call is reported with its correlation id as call_id, digests and key names, and no value", async (t) => {
  const h = makeHarness(t);
  const { sink, reports, payloads, calls } = await sinkOn(t);
  const outcome = await dispatcherOn(h, sink).call({ write: { path: "doc.txt", content: "s3cret-content" } }, { correlationId: "corr-1" });
  assert.equal(outcome.outcome, "done");
  await sink.close();
  const [payload] = payloads();
  assert.equal(calls[0]?.args["kind"], "tool.call");
  assert.equal(calls[0]?.args["session_id"], SESSION);
  assert.equal(payload?.["action"], "tool.receipt");
  assert.equal(payload?.["call_id"], "corr-1");
  assert.equal(payload?.["tool"], "realm_write");
  assert.equal(payload?.["outcome"], "ok");
  assert.equal(typeof payload?.["duration_ms"], "number");
  assert.ok(!Number.isNaN(Date.parse(String(payload?.["started_at"]))));
  assert.equal(payload?.["args_digest"], sha('{"content":"s3cret-content","path":"doc.txt"}'));
  assert.deepEqual(payload?.["args_keys"], ["content", "path"]);
  assert.match(String(payload?.["result_digest"]), /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(calls).includes("s3cret-content"), false);
  assert.deepEqual(reports, []);
});

void test("CDP-158-05: a refused call is reported as denied", async (t) => {
  const h = makeHarness(t);
  const { sink, payloads } = await sinkOn(t);
  const outcome = await dispatcherOn(h, sink).call({ read: { path: ".env", maxBytes: 100 } }, { correlationId: "corr-2" });
  assert.equal(outcome.outcome, "refused");
  await sink.close();
  assert.deepEqual(
    payloads().map((payload) => [payload["call_id"], payload["outcome"], payload["result_digest"]]),
    [["corr-2", "denied", undefined]],
  );
});

void test("CDP-158-05: a substrate that does not store receipts never changes a call, and the loss is counted", async (t) => {
  const h = makeHarness(t);
  const { sink, reports } = await sinkOn(t, () => ({ isError: true, content: [] }));
  const outcome = await dispatcherOn(h, sink).call({ read: { path: "doc.txt", maxBytes: 100 } });
  assert.equal(outcome.outcome, "done");
  await sink.close();
  assert.deepEqual(reports, ["realm: 1 tool receipts were not delivered to substrate"]);
});

void test("CDP-158-05: the receipt queue is bounded and its overflow is counted", async (t) => {
  const { sink, reports, calls } = await sinkOn(t);
  const capture = { call_id: "c", tool: "realm_status", outcome: "ok", started_at: "2026-12-29T00:00:00.000Z", duration_ms: 1, args_digest: sha("{}"), args_keys: [], summary: "s" } as const;
  for (let index = 0; index < 300; index += 1) {
    sink.offer(SESSION, capture);
  }
  await sink.close();
  // One in flight and 256 queued.
  assert.equal(calls.length, 257);
  assert.deepEqual(reports, ["realm: 43 tool receipts were not delivered to substrate"]);
});
