import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createEventBus } from "../../src/core/events.js";
import { createReceiptSink } from "../../src/knowledge/receipts.js";
import { gateMutation, type GateOutcome } from "../../src/lifecycle/mutation-gate.js";
import { ToolDispatcher, type ToolDispatcherDeps } from "../../src/tools/dispatch.js";
import { substrateServer } from "../knowledge/substrate-server.js";
import { ADVISORY, SESSION, makeHarness, type Harness } from "../support/fake-tools.js";

const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function dispatcherOn(
  h: Harness,
  receipts: ToolDispatcherDeps["receipts"],
  mutationGate: () => GateOutcome = () => gateMutation(ADVISORY, h.machine.snapshot().state),
): ToolDispatcher {
  return new ToolDispatcher({
    sessionId: SESSION,
    boundRoot: h.root,
    policy: ADVISORY,
    controller: {
      events: createEventBus(),
      snapshot: () => h.machine.snapshot(),
      mutationGate,
      create: () => Promise.resolve(h.machine.snapshot()),
    },
    locks: h.locks,
    stateDir: h.stateDir,
    runOpenShell: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "", truncated: false }),
    ...(receipts === undefined ? {} : { receipts }),
  });
}

const brokenGate = (): never => {
  throw new TypeError("gate broke");
};

void test("CDP-158-05: a call that throws is reported as an error and still throws, with or without a sink", async (t) => {
  const h = makeHarness(t);
  const { sink, payloads } = await sinkOn(t);
  const write = { write: { path: "doc.txt", content: "x" } };
  await assert.rejects(dispatcherOn(h, sink, brokenGate).call(write, { correlationId: "corr-3" }), TypeError);
  await assert.rejects(dispatcherOn(h, undefined, brokenGate).call(write), TypeError);
  await sink.close();
  assert.deepEqual(
    payloads().map((payload) => payload["outcome"]),
    ["error"],
  );
});

void test("CDP-158-05: closing is bounded when substrate never answers, and every receipt is counted", async (t) => {
  const server = createServer(() => undefined);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/mcp`;
  const reports: string[] = [];
  const sink = createReceiptSink({ url, token: "test-token", timeoutMs: 50 }, (line) => reports.push(line));
  const capture = { call_id: "c", tool: "realm_status", outcome: "ok", started_at: "2026-12-29T00:00:00.000Z", duration_ms: 1, args_digest: sha("{}"), args_keys: [], summary: "s" } as const;
  for (let index = 0; index < 3; index += 1) {
    sink.offer(SESSION, capture);
  }
  await sink.close();
  assert.deepEqual(reports, ["realm: 3 tool receipts were not delivered to substrate"]);
});

async function sinkOn(t: TestContext, answer: () => unknown = () => ({ stored: true })) {
  const server = await substrateServer(t, answer);
  const reports: string[] = [];
  const sink = createReceiptSink(server.config, (line) => reports.push(line));
  const payloads = (): Record<string, unknown>[] => server.calls.map((call) => call.args["payload"] as Record<string, unknown>);
  return { sink, reports, payloads, calls: server.calls };
}

void test("CDP-158-05: a completed call is reported with its correlation id in call_id, digests and key names, and no value", async (t) => {
  const h = makeHarness(t);
  const { sink, reports, payloads, calls } = await sinkOn(t);
  const outcome = await dispatcherOn(h, sink).call({ write: { path: "doc.txt", content: "s3cret-content" } }, { correlationId: "corr-1" });
  assert.equal(outcome.outcome, "done");
  await sink.close();
  const [payload] = payloads();
  assert.equal(calls[0]?.args["kind"], "tool.call");
  assert.equal(calls[0].args["session_id"], SESSION);
  assert.equal(payload?.["action"], "tool.receipt");
  assert.match(String(payload["call_id"]), /^corr-1\.[0-9a-f-]{36}$/);
  assert.equal(payload["tool"], "realm_write");
  assert.equal(payload["outcome"], "ok");
  assert.equal(typeof payload["duration_ms"], "number");
  assert.ok(!Number.isNaN(Date.parse(String(payload["started_at"]))));
  assert.equal(payload["args_digest"], sha('{"content":"s3cret-content","path":"doc.txt"}'));
  assert.deepEqual(payload["args_keys"], ["content", "path"]);
  assert.match(String(payload["result_digest"]), /^[0-9a-f]{64}$/);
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
    payloads().map((payload) => [payload["outcome"], payload["result_digest"]]),
    [["denied", undefined]],
  );
  assert.match(String(payloads()[0]?.["call_id"]), /^corr-2\./);
});

void test("CDP-158-05: calls that reuse a correlation id are reported under different call_ids", async (t) => {
  const h = makeHarness(t);
  const { sink, payloads } = await sinkOn(t);
  const dispatcher = dispatcherOn(h, sink);
  await dispatcher.call({ read: { path: "doc.txt", maxBytes: 100 } }, { correlationId: "task-42" });
  await dispatcher.call({ read: { path: "doc.txt", maxBytes: 100 } }, { correlationId: "task-42" });
  await sink.close();
  const ids = payloads().map((payload) => String(payload["call_id"]));
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
  for (const id of ids) {
    assert.match(id, /^task-42\./);
  }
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
