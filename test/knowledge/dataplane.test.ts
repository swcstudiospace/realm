import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { RealmError } from "../../src/core/errors.js";
import { createCompensatorRegistry } from "../../src/effects/compensators.js";
import { createDataplaneGate, type DataplaneGate } from "../../src/knowledge/dataplane.js";

// The data plane gates against a fake substrate MCP server on a loopback port: the fake answers dataplane_* and events_emit
// calls from a per-test table and records them, so the tests pin which refusals stop the daemon.

interface Call {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

async function gateOn(t: TestContext, answer: (call: Call) => unknown, crewId?: () => string): Promise<{ gate: DataplaneGate; calls: Call[] }> {
  const calls: Call[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; method: string; params: { name: string; arguments: Record<string, unknown> } };
      let result: unknown = {};
      if (body.method === "tools/call") {
        const call = { name: body.params.name, args: body.params.arguments };
        calls.push(call);
        result = { content: [{ type: "text", text: JSON.stringify(answer(call)) }] };
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/mcp`;
  return { gate: createDataplaneGate({ config: { url, token: "test-token", dataplane: true }, sessionId: "s1", compensators: createCompensatorRegistry("/nonexistent"), ...(crewId === undefined ? {} : { crewId }) }), calls };
}

const admits = { ok: true, result: { writes: true, epoch: null, writePaths: [], reviewPaths: ["src"] } };
const record = (state: string, data: Record<string, unknown> = {}) => ({ ok: true, record: { key: "s1:k", state, data } });

const refusedWith =
  (code: string) =>
  (error: unknown): boolean =>
    error instanceof RealmError && error.code === code;

void test("a write under a review path is held until approved, then applied with the digest it wrote", async (t) => {
  let state = "staged";
  const { gate, calls } = await gateOn(t, (call) => {
    if (call.name === "dataplane_query") return call.args["query"] === "approved" ? { ok: true, result: [] } : admits;
    return record(call.args["action"] === "create" ? state : "applied");
  });
  await assert.rejects(gate.admitWrite("src/a.ts", sha("old"), "new"), refusedWith("POLICY_DENIED"));
  state = "approved";
  const admitted = await gate.admitWrite("src/a.ts", sha("old"), "new");
  assert.equal(admitted.ifMatchSha256, sha("old"));
  assert.equal(await admitted.committed(), null);
  const last = calls.at(-1);
  assert.equal(last?.args["action"], "apply");
  assert.deepEqual(last?.args["input"], { observedDigest: sha("new") });
});

void test("an approval found already applied after a restart is recorded, one the file moved past is marked stale", async (t) => {
  const { gate, calls } = await gateOn(t, (call) => {
    if (call.name === "dataplane_query") {
      if (call.args["query"] !== "approved") return admits;
      return {
        ok: true,
        result: [
          { key: "s1:done", state: "approved", data: { path: "src/a.ts", beforeDigest: sha("v1"), afterDigest: sha("v2") } },
          { key: "s1:old", state: "approved", data: { path: "src/a.ts", beforeDigest: sha("v0"), afterDigest: sha("v9") } },
        ],
      };
    }
    return record("applied");
  });
  await gate.admitWrite("src/a.ts", sha("v2"), "v2");
  const moves = calls.filter((call) => call.name === "dataplane_act").map((call) => [call.args["key"], call.args["action"]]);
  assert.deepEqual(moves, [["s1:done", "apply"], ["s1:old", "markStale"]]);
});

void test("a session that failed a narrowing epoch cannot write, and a secret is not released without a redeemed lease", async (t) => {
  const { gate } = await gateOn(t, (call) => {
    if (call.name === "dataplane_query") return { ok: true, result: { writes: false } };
    if (call.args["action"] === "issue") return { ok: false, code: "dataplane.refused", error: "not declared" };
    return record("requested");
  });
  await assert.rejects(gate.admitWrite("docs/a.md", null, "x"), refusedWith("POLICY_DENIED"));
  await assert.rejects(gate.leaseSecret("npm", "registry.example"), refusedWith("POLICY_DENIED"));
});

void test("a crew claim substrate refuses, or one another member holds, stops the write", async (t) => {
  let claim: unknown = { ok: false, code: "dataplane.refused", error: "this claim would deadlock" };
  const { gate } = await gateOn(t, (call) => {
    if (call.name === "dataplane_query") return { ok: true, result: { writes: true, writePaths: [], reviewPaths: [] } };
    return claim;
  }, () => "crew-1");
  await assert.rejects(gate.admitWrite("a.ts", null, "x"), refusedWith("LOCK_CONFLICT"));
  claim = record("waiting");
  await assert.rejects(gate.admitWrite("a.ts", null, "x"), refusedWith("LOCK_CONFLICT"));
  claim = { ok: false, code: "dataplane.unavailable", error: "down" };
  assert.match((await gate.admitWrite("a.ts", null, "x")).warning ?? "", /claims are unavailable/);
});

void test("a lapsed review is followed by a new request, a declined change stays declined", async (t) => {
  let decidedBy: string | null = null;
  const { gate, calls } = await gateOn(t, (call) => {
    if (call.name === "dataplane_query") return call.args["query"] === "approved" ? { ok: true, result: [] } : admits;
    const input = call.args["input"] as { generation?: number } | undefined;
    if (call.args["action"] !== "create") return record("applied");
    return input?.generation === 0 ? record("rejected", { decidedBy }) : record("approved");
  });
  await gate.admitWrite("src/a.ts", sha("old"), "new");
  decidedBy = "claude-code";
  const before = calls.length;
  await assert.rejects(gate.admitWrite("src/a.ts", sha("old"), "new"), refusedWith("POLICY_DENIED"));
  assert.equal(calls.slice(before).filter((call) => call.args["action"] === "create").length, 1);
});

void test("a push is journalled with what it moves, and one that moved nothing is voided", async (t) => {
  const { gate, calls } = await gateOn(t, () => record("recorded"));
  const entry = await gate.journalPush(3, { remote: "github.com/o/r", ref: "refs/heads/main", before: "a".repeat(40), after: "b".repeat(40) });
  await entry.unchanged();
  const [made, voided] = calls.map((call) => call.args);
  assert.equal((made?.["input"] as { effect: string }).effect, `git push github.com/o/r refs/heads/main ${"a".repeat(40)}..${"b".repeat(40)}`);
  assert.equal(voided?.["action"], "void");
});
