// Phase 64 U5: the MCP surface contract. The caller's `_meta` id reaches the
// dispatcher as context beside — never inside — the frozen ToolCall map; an
// absent or malformed id mints instead and never refuses; a refusal before
// admission writes no audit line. The server invents no upId, host or kid.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PassThrough, Writable } from "node:stream";
import { createMcpServer, type McpDispatcher } from "../../src/mcp/server.js";
import { makeHarness, WORKLOAD, type Harness } from "../support/fake-tools.js";
import { boundedWait } from "../support/timing.js";

const CALLER = "caller-surface-1";
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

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
  const value = JSON.parse(line) as Record<string, unknown>;
  assert.ok("result" in value, "expected a result reply");
  return value["result"] as Record<string, unknown>;
}

function linesOf(h: Harness, correlationId: string): Record<string, unknown>[] {
  return h.auditLines().filter((line) => line["correlationId"] === correlationId);
}

void test("U5 surface: the caller id arrives as context beside the frozen ToolCall", async (t) => {
  const h = makeHarness(t);
  const raws: unknown[] = [];
  const contexts: unknown[] = [];
  const real = h.dispatcher.call.bind(h.dispatcher);
  h.dispatcher.call = async (raw: unknown, context?: { readonly correlationId?: string }) => {
    raws.push(raw);
    contexts.push(context);
    return real(raw, context);
  };
  const stdout = await drive(h.dispatcher, [
    toolRequest(1, "exec", { argv: [...WORKLOAD] }, { correlationId: CALLER }),
  ]);
  assert.equal(resultOf(stdout[0] as string)["isError"], false);
  assert.deepEqual(raws, [{ exec: { argv: [...WORKLOAD] } }], "the ToolCall map carries no id member");
  assert.deepEqual(contexts, [{ correlationId: CALLER }], "the id travels as dispatcher context");
  assert.deepEqual(
    linesOf(h, CALLER).map((line) => line["phase"]),
    ["admission", "result"],
  );
});

void test("U5 surface: a malformed caller id mints instead of refusing", async (t) => {
  const h = makeHarness(t);
  const stdout = await drive(h.dispatcher, [
    toolRequest(1, "exec", { argv: [...WORKLOAD] }, { correlationId: "has spaces and/slashes!!" }),
    toolRequest(2, "exec", { argv: [...WORKLOAD] }, { correlationId: 7 }),
  ]);
  assert.equal(stdout.length, 2);
  for (const line of stdout) {
    assert.equal(resultOf(line)["isError"], false, "a malformed caller id never refuses the call");
  }
  const entries = h.auditLines();
  assert.equal(entries.length, 4);
  // tools/call requests run concurrently, so the two calls' audit lines interleave;
  // each call's pair is joined by its correlation id, not by position.
  const ids = [...new Set(entries.map((line) => line["correlationId"]))];
  assert.equal(ids.length, 2, "each malformed caller id minted its own id");
  assert.equal(ids.includes("has spaces and/slashes!!"), false, "the malformed caller id never reaches the audit log");
  for (const id of ids) {
    assert.match(String(id), ID_PATTERN);
    assert.deepEqual(
      linesOf(h, String(id)).map((line) => line["phase"]),
      ["admission", "result"],
      "both audit lines of a malformed-id call share its minted id",
    );
  }
});

void test("U5 surface: an id-less call mints one id and invents no labels", async (t) => {
  const h = makeHarness(t);
  const stdout = await drive(h.dispatcher, [toolRequest(1, "status", {})]);
  assert.equal(resultOf(stdout[0] as string)["isError"], false);
  const entries = h.auditLines();
  assert.equal(entries.length, 2);
  const minted = entries[0]?.["correlationId"];
  assert.match(String(minted), ID_PATTERN);
  assert.equal(entries[1]?.["correlationId"], minted);
  for (const entry of entries) {
    assert.equal("upId" in entry, false);
    assert.equal("host" in entry, false);
    assert.equal("kid" in entry, false);
  }
});

void test("U5 surface: a refusal before admission writes no audit line", async (t) => {
  const h = makeHarness(t);
  const stdout = await drive(h.dispatcher, [
    toolRequest(1, "exec", { shell: true, script: "echo hi" }, { correlationId: CALLER }),
  ]);
  const result = resultOf(stdout[0] as string);
  assert.equal(result["isError"], true);
  assert.equal((result["structuredContent"] as Record<string, unknown>)["code"], "SHELL_NOT_ALLOWED");
  assert.equal(h.auditText(), "", "a call refused before admission leaves no audit line");
});

void test("U5 surface: the caller id joins in the legacy era too", async (t) => {
  const h = makeHarness(t);
  const stdout = await drive(h.dispatcher, [
    request(1, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "surface-test", version: "0" },
    }),
    toolRequest(2, "exec", { argv: [...WORKLOAD] }, { correlationId: CALLER }),
  ]);
  assert.equal(stdout.length, 2);
  assert.equal(resultOf(stdout[1] as string)["isError"], false);
  assert.deepEqual(
    linesOf(h, CALLER).map((line) => line["phase"]),
    ["admission", "result"],
  );
});
