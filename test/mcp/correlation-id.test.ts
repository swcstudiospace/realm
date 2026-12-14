// Phase 64: caller correlation id at the MCP surface. Every test drives the real MCP
// server over in-memory stdio against the real ToolDispatcher from makeHarness, and joins
// the reply against the real audit log. The only fake is the OpenShell runner, which
// starts no process.

import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { createMcpServer, type McpDispatcher } from "../../src/mcp/server.js";
import { OpenShellRunnerError } from "../../src/runtime/openshell.js";
import { makeHarness, WORKLOAD, type Harness } from "../support/fake-tools.js";
import { boundedWait } from "../support/timing.js";

const CALLER = "caller-phase-64-a";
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

interface DriveResult {
  readonly stdoutLines: string[];
  readonly stderr: string;
}

async function drive(dispatcher: McpDispatcher, lines: readonly string[]): Promise<DriveResult> {
  const input = new PassThrough();
  const output = new PassThrough();
  const stderrChunks: string[] = [];
  const stderr = new Writable({
    write(chunk, _encoding, callback) {
      stderrChunks.push(String(chunk));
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
  return { stdoutLines: stdout === "" ? [] : stdout.slice(0, -1).split("\n"), stderr: stderrChunks.join("") };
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

void test("Phase 64: a caller _meta correlation id flows onto both exec audit lines", async (t) => {
  const h = makeHarness(t);
  const driven = await drive(h.dispatcher, [
    toolRequest(1, "exec", { argv: [...WORKLOAD] }, { correlationId: CALLER }),
  ]);
  assert.equal(driven.stdoutLines.length, 1);
  assert.equal(resultOf(driven.stdoutLines[0] as string)["isError"], false);
  const joined = linesOf(h, CALLER);
  assert.deepEqual(
    joined.map((line) => line["phase"]),
    ["admission", "result"],
    "both audit lines carry the caller id",
  );
  assert.ok(
    joined.every((line) => line["execSummary"] !== undefined),
    "both exec lines record the caller argv",
  );
});

void test("Phase 64: a call without a caller id keeps working with a minted id and no invented labels", async (t) => {
  const h = makeHarness(t);
  const driven = await drive(h.dispatcher, [toolRequest(1, "status", {})]);
  assert.equal(driven.stdoutLines.length, 1);
  assert.equal(resultOf(driven.stdoutLines[0] as string)["isError"], false);
  const entries = h.auditLines();
  assert.equal(entries.length, 2);
  const minted = entries[0]?.["correlationId"];
  assert.equal(typeof minted, "string");
  assert.match(minted as string, ID_PATTERN);
  assert.equal(entries[1]?.["correlationId"], minted, "both lines share the minted id");
  for (const entry of entries) {
    assert.equal("upId" in entry, false, "no up session is invented for an id-less call");
    assert.equal("host" in entry, false, "no host label is invented for an id-less call");
    assert.equal("kid" in entry, false, "no key label is invented for an id-less call");
  }
});

void test("Phase 64: a malformed caller id mints instead of refusing", async (t) => {
  const h = makeHarness(t);
  const driven = await drive(h.dispatcher, [
    toolRequest(1, "exec", { argv: [...WORKLOAD] }, { correlationId: "has spaces and/slashes!!" }),
    toolRequest(2, "exec", { argv: [...WORKLOAD] }, { correlationId: 7 }),
    toolRequest(3, "status", {}, { correlationId: "third-call-valid-id" }),
  ]);
  assert.equal(driven.stdoutLines.length, 3);
  for (const line of driven.stdoutLines) {
    assert.equal(resultOf(line)["isError"], false, "a malformed caller id never refuses the call");
  }
  const entries = h.auditLines();
  assert.equal(entries.length, 6);
  // tools/call requests run concurrently, so the three calls' audit lines interleave;
  // each call's pair is joined by its correlation id, not by position.
  const ids = [...new Set(entries.map((line) => line["correlationId"]))];
  assert.equal(ids.length, 3, "each call carries exactly one correlation id");
  assert.equal(ids.includes("has spaces and/slashes!!"), false, "the malformed caller id never reaches the audit log");
  const minted = ids.filter((id) => id !== "third-call-valid-id");
  assert.equal(minted.length, 2, "each malformed caller id minted its own id");
  for (const id of minted) {
    assert.match(String(id), ID_PATTERN);
    assert.deepEqual(
      linesOf(h, String(id)).map((line) => line["phase"]),
      ["admission", "result"],
      "both audit lines of a malformed-id call share its minted id",
    );
  }
  const joined = linesOf(h, "third-call-valid-id");
  assert.deepEqual(
    joined.map((line) => line["phase"]),
    ["admission", "result"],
    "a valid id on a later call still joins",
  );
});

void test("Phase 64: a denial recorded after admission carries the caller id", async (t) => {
  const h = makeHarness(t);
  h.setRunner(() => Promise.reject(new OpenShellRunnerError("timed-out")));
  const driven = await drive(h.dispatcher, [
    toolRequest(1, "exec", { argv: [...WORKLOAD] }, { correlationId: CALLER }),
  ]);
  assert.equal(driven.stdoutLines.length, 1);
  const result = resultOf(driven.stdoutLines[0] as string);
  assert.equal(result["isError"], true);
  assert.equal((result["structuredContent"] as Record<string, unknown>)["code"], "TOOL_TIMEOUT");
  const joined = linesOf(h, CALLER);
  assert.deepEqual(
    joined.map((line) => line["phase"]),
    ["admission", "result"],
    "the denial result line joins on the caller id",
  );
  assert.equal(joined[1]?.["outcome"], "TOOL_TIMEOUT");
});

void test("Phase 64: a refusal before admission writes no audit line (D-90)", async (t) => {
  const h = makeHarness(t);
  const driven = await drive(h.dispatcher, [
    toolRequest(1, "exec", { shell: true, script: "echo hi" }, { correlationId: CALLER }),
  ]);
  assert.equal(driven.stdoutLines.length, 1);
  const result = resultOf(driven.stdoutLines[0] as string);
  assert.equal(result["isError"], true);
  assert.equal((result["structuredContent"] as Record<string, unknown>)["code"], "SHELL_NOT_ALLOWED");
  assert.equal(h.auditText(), "", "a call refused before admission leaves no audit line");
});

void test("Phase 64: the caller id joins in the legacy era too", async (t) => {
  const h = makeHarness(t);
  const driven = await drive(h.dispatcher, [
    request(1, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "correlation-test", version: "0" },
    }),
    toolRequest(2, "exec", { argv: [...WORKLOAD] }, { correlationId: CALLER }),
  ]);
  assert.equal(driven.stdoutLines.length, 2);
  const result = resultOf(driven.stdoutLines[1] as string);
  assert.equal(result["resultType"], undefined, "the legacy shape is unchanged");
  assert.equal(result["isError"], false);
  assert.deepEqual(
    linesOf(h, CALLER).map((line) => line["phase"]),
    ["admission", "result"],
  );
});

void test("Phase 64: the dispatcher still refuses a malformed programmatic id without writing", async (t) => {
  const h = makeHarness(t);
  const outcome = await h.dispatcher.call({ status: {} }, { correlationId: "not valid!!" });
  assert.equal(outcome.outcome, "refused");
  assert.equal(outcome.code, "SCHEMA_INVALID");
  assert.equal(h.auditText(), "", "a malformed context id writes nothing");
});
