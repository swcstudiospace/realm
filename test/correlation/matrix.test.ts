// Phase 64 U1: executable correlation matrix (hermetic subset). Every test
// drives the real module with no process and no socket: the real MCP server
// over in-memory stdio, the real channel validator, and the real dispatcher
// from makeHarness against the real audit log. The socket legs (host forward,
// daemon mint-or-forward, gate denial log, hermetic end-to-end) are executed
// by the owning units' files; the full crossing list lives in MATRIX.md.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PassThrough, Writable } from "node:stream";
import { parseControlSelection } from "../../src/daemon/channel.js";
import { createMcpServer, type McpDispatcher } from "../../src/mcp/server.js";
import { isCorrelationId, newCorrelationId } from "../../src/observe/ids.js";
import { OpenShellRunnerError } from "../../src/runtime/openshell.js";
import { makeHarness, WORKLOAD, type Harness } from "../support/fake-tools.js";
import { boundedWait } from "../support/timing.js";

const CALLER = "matrix-caller-1";
const SELECTION = { workspaceRoot: "/srv/project", sessionId: "p0123456789ab" };
const CALL = { status: {} };

function request(id: number, method: string, params: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

function toolRequest(id: number, name: string, args: unknown, meta?: Record<string, unknown>): string {
  const params: Record<string, unknown> = { name, arguments: args };
  if (meta !== undefined) {
    params["_meta"] = meta;
  }
  return request(id, "tools/call", params);
}

async function drive(dispatcher: McpDispatcher, lines: readonly string[]): Promise<string[]> {
  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  const server = createMcpServer(dispatcher, input, output, stderr);
  let stdout = "";
  output.on("data", (chunk) => {
    stdout += String(chunk);
  });
  for (const line of lines) {
    input.write(`${line}\n`);
  }
  input.end();
  await boundedWait(server.closed, "mcp server close after stdin ended");
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  return stdout === "" ? [] : stdout.slice(0, -1).split("\n");
}

function resultOf(line: string): Record<string, unknown> {
  const value: unknown = JSON.parse(line);
  assert.equal(typeof value, "object");
  assert.notEqual(value, null);
  const record = value as Record<string, unknown>;
  assert.ok("result" in record, "expected a result reply");
  return record["result"] as Record<string, unknown>;
}

function linesOf(h: Harness, correlationId: string): Record<string, unknown>[] {
  return h.auditLines().filter((line) => line["correlationId"] === correlationId);
}

void test("U1 matrix: MCP accepts a valid caller id onto both audit lines (crossings 1, 9)", async (t) => {
  const h = makeHarness(t);
  const stdout = await drive(h.dispatcher, [toolRequest(1, "exec", { argv: [...WORKLOAD] }, { correlationId: CALLER })]);
  assert.equal(stdout.length, 1);
  assert.equal(resultOf(stdout[0] as string)["isError"], false);
  assert.deepEqual(
    linesOf(h, CALLER).map((line) => line["phase"]),
    ["admission", "result"],
  );
});

void test("U1 matrix: MCP mints for an id-less call and invents no labels (crossings 2, 15)", async (t) => {
  const h = makeHarness(t);
  const stdout = await drive(h.dispatcher, [toolRequest(1, "status", {})]);
  assert.equal(stdout.length, 1);
  assert.equal(resultOf(stdout[0] as string)["isError"], false);
  const entries = h.auditLines();
  assert.equal(entries.length, 2);
  const minted = entries[0]?.["correlationId"];
  assert.equal(typeof minted, "string");
  assert.ok(isCorrelationId(minted));
  assert.equal(entries[1]?.["correlationId"], minted);
  for (const entry of entries) {
    assert.equal("upId" in entry, false);
    assert.equal("host" in entry, false);
    assert.equal("kid" in entry, false);
  }
});

void test("U1 matrix: MCP mints over a malformed caller id and never refuses for it (crossing 2)", async (t) => {
  const h = makeHarness(t);
  const stdout = await drive(h.dispatcher, [
    toolRequest(1, "exec", { argv: [...WORKLOAD] }, { correlationId: "has spaces and/slashes!!" }),
  ]);
  assert.equal(stdout.length, 1);
  assert.equal(resultOf(stdout[0] as string)["isError"], false, "a malformed caller id never refuses the call");
  const entries = h.auditLines();
  assert.equal(entries.length, 2);
  assert.notEqual(entries[0]?.["correlationId"], "has spaces and/slashes!!");
  assert.equal(entries[0]?.["correlationId"], entries[1]?.["correlationId"]);
});

void test("U1 matrix: the caller id travels outside the frozen ToolCall map (crossing 3)", async (t) => {
  const h = makeHarness(t);
  const raws: unknown[] = [];
  const real = h.dispatcher.call.bind(h.dispatcher);
  h.dispatcher.call = async (raw: unknown, context?: { readonly correlationId?: string }) => {
    raws.push(raw);
    return real(raw, context);
  };
  await drive(h.dispatcher, [toolRequest(1, "exec", { argv: [...WORKLOAD] }, { correlationId: CALLER })]);
  assert.deepEqual(raws, [{ exec: { argv: [...WORKLOAD] } }], "the dispatched ToolCall carries no id member");
});

void test("U1 matrix: the channel validator copies a valid id through and never refuses for it (crossing 7)", () => {
  assert.deepEqual(parseControlSelection("tool", { selection: SELECTION, tool: CALL }), {
    selection: SELECTION,
  });
  assert.deepEqual(
    parseControlSelection("tool", { selection: SELECTION, tool: CALL, correlationId: CALLER }),
    { selection: SELECTION, correlationId: CALLER },
  );
  assert.deepEqual(
    parseControlSelection("tool", { selection: SELECTION, tool: CALL, token: "rcap1.a.b", correlationId: CALLER }),
    { selection: SELECTION, correlationId: CALLER },
  );
  assert.deepEqual(
    parseControlSelection("tool", { selection: SELECTION, tool: CALL, correlationId: "has spaces!!" }),
    { selection: SELECTION },
    "a malformed id is dropped, never refused; the daemon mints over it",
  );
  assert.throws(
    () => parseControlSelection("tool", { selection: SELECTION, tool: CALL, host: "claude" }),
    "an identity member is still refused",
  );
  assert.throws(
    () => parseControlSelection("tool", { selection: SELECTION, tool: CALL, extra: 1 }),
    "an unknown member is still refused",
  );
});

void test("U1 matrix: an execution-failure result line joins on the caller id (crossing 10)", async (t) => {
  const h = makeHarness(t);
  h.setRunner(() => Promise.reject(new OpenShellRunnerError("timed-out")));
  const stdout = await drive(h.dispatcher, [
    toolRequest(1, "exec", { argv: [...WORKLOAD] }, { correlationId: CALLER }),
  ]);
  assert.equal(resultOf(stdout[0] as string)["isError"], true);
  const joined = linesOf(h, CALLER);
  assert.deepEqual(
    joined.map((line) => line["phase"]),
    ["admission", "result"],
  );
  assert.equal(joined[1]?.["outcome"], "TOOL_TIMEOUT");
});

void test("U1 matrix: an unreadable tool stays unaudited with no phantom id (crossing 13)", async (t) => {
  const h = makeHarness(t);
  const outcome = await h.dispatcher.call({ nope: {} });
  assert.equal(outcome.outcome, "refused");
  assert.equal(h.auditText(), "");
});

void test("U1 matrix: a malformed programmatic id is refused without writing (crossing 13)", async (t) => {
  const h = makeHarness(t);
  const outcome = await h.dispatcher.call({ status: {} }, { correlationId: "not valid!!" });
  assert.equal(outcome.outcome, "refused");
  assert.equal(outcome.code, "SCHEMA_INVALID");
  assert.equal(h.auditText(), "");
});

void test("U1 matrix: minted ids match the validated shape (crossings 14-15)", () => {
  assert.ok(isCorrelationId(newCorrelationId()));
  assert.equal(isCorrelationId("has spaces and/slashes!!"), false);
  assert.equal(isCorrelationId(7), false);
});
