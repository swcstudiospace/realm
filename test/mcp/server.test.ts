import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { STATUS_LABELS } from "../../src/core/status.js";
import { ERROR_CATALOGUE, makeRealmError, RealmError } from "../../src/core/errors.js";
import {
  createMcpServer,
  MCP_TOOL_DESCRIPTORS,
  type McpDispatcher,
} from "../../src/mcp/server.js";
import {
  MCP_MODERN_VERSION,
  MCP_SUPPORTED_VERSIONS,
  META_PROTOCOL_VERSION,
  UNSUPPORTED_PROTOCOL_VERSION,
} from "../../src/mcp/protocol.js";
import type { ToolOutcome } from "../../src/tools/dispatch.js";
import { makeHarness, WORKLOAD } from "../support/fake-tools.js";
import { annotationViolations } from "../support/mcp-annotation-pins.js";
import { startRealmDaemon } from "../support/realm-daemon-fixture.js";
import { sessionIdOfWorkspace } from "../../src/session/paths.js";
import { boundedWait } from "../support/timing.js";

// TOOL-05 MCP stdio server proof (P5-D2, P5-D9, P5-D11). Every test drives the real
// server over in-memory stdio streams against the real ToolDispatcher from makeHarness.
// The only fake is the OpenShell runner, which starts no process. Refusals are compared
// against ERROR_CATALOGUE, so the retryable flag is always the catalogue value.

function request(id: number, method: string, params: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

function toolRequest(id: number, name: string, args: unknown): string {
  return request(id, "tools/call", { name, arguments: args });
}

interface DriveResult {
  readonly stdout: string;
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
  return {
    stdout,
    stdoutLines: stdout === "" ? [] : stdout.slice(0, -1).split("\n"),
    stderr: stderrChunks.join(""),
  };
}

function parseLine(line: string): Record<string, unknown> {
  const value: unknown = JSON.parse(line);
  assert.equal(typeof value, "object");
  assert.notEqual(value, null);
  return value as Record<string, unknown>;
}

function resultOf(line: string): unknown {
  const parsed = parseLine(line);
  assert.equal(parsed["jsonrpc"], "2.0");
  assert.ok("result" in parsed, "expected a result reply");
  return parsed["result"];
}

void test("TOOL-05: a well-formed request yields exactly one newline-terminated JSON-RPC message on stdout", async (t) => {
  const h = makeHarness(t);
  const driven = await drive(h.dispatcher, [request(1, "server/discover", {})]);
  assert.equal(driven.stdoutLines.length, 1);
  assert.ok(driven.stdout.endsWith("\n"), "the reply is newline-terminated");
  const parsed = parseLine(driven.stdoutLines[0] as string);
  assert.equal(parsed["jsonrpc"], "2.0");
  assert.equal(parsed["id"], 1);
  assert.ok("result" in parsed);
  assert.equal(driven.stderr, "", "a well-formed request logs nothing");
});

void test("TOOL-05: a malformed line gets a parse error reply on stdout, and its diagnostic goes to stderr", async (t) => {
  const h = makeHarness(t);
  const malformed = await drive(h.dispatcher, ["{not json"]);
  assert.deepEqual(malformed.stdoutLines.map((line) => parseLine(line)), [{ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }]);
  assert.match(malformed.stderr, /mcp: /, "the rejection is diagnosed on stderr");
  assert.equal(malformed.stderr, "mcp: rejected malformed line reason=SCHEMA_INVALID\n", "the malformed-line diagnostic carries the SCHEMA_INVALID code");

  const mixed = await drive(h.dispatcher, ["{oops", request(2, "server/discover", {})]);
  assert.equal(mixed.stdoutLines.length, 2, "the malformed line and the well-formed request each get one reply");
  assert.equal(parseLine(mixed.stdoutLines[0] as string)["id"], null);
  assert.equal(parseLine(mixed.stdoutLines[1] as string)["id"], 2);
  assert.match(mixed.stderr, /mcp: /, "the malformed fragment is still diagnosed on stderr");
});

// Notifications and unusable ids (Phase 7 re-verification item 7). The MCP twin of the ACP cases in test/acp/agent.test.ts
// ("a _realm/tool notification without an id ..." and "a request whose id is neither a string, number, nor null ...").
// A line is routed by parseRequest and handleLine in src/mcp/server.ts.

// The harness dispatcher with every call recorded, so a test can prove which messages reached it.
function spiedDispatcher(t: Parameters<typeof makeHarness>[0]): { readonly dispatcher: McpDispatcher; readonly seen: unknown[] } {
  const h = makeHarness(t);
  const seen: unknown[] = [];
  const inner = h.dispatcher.call.bind(h.dispatcher);
  const dispatcher: McpDispatcher = {
    call: (raw: unknown): Promise<ToolOutcome> => {
      seen.push(raw);
      return inner(raw);
    },
  };
  return { dispatcher, seen };
}

void test("TOOL-05: a JSON-RPC notification (no id) takes no reply and no diagnostic, and a tools/call notification is never dispatched", async (t) => {
  // handleLine: parseRequest accepts a message with no id, then `request.id === undefined` returns before dispatchMethod.
  const { dispatcher, seen } = spiedDispatcher(t);
  const notification = (method: string, params: unknown): string => JSON.stringify({ jsonrpc: "2.0", method, params });
  const driven = await drive(dispatcher, [
    notification("notifications/initialized", {}),
    notification("tools/call", { name: "write", arguments: { path: "notify.txt", content: "never" } }),
    notification("no/such-method", {}),
    request(7, "server/discover", {}),
  ]);
  assert.equal(driven.stdoutLines.length, 1, "only the request is answered; the three notifications take no reply line");
  assert.equal(parseLine(driven.stdoutLines[0] as string)["id"], 7);
  assert.equal(driven.stderr, "", "a notification is not an error, so nothing is diagnosed on stderr");
  assert.equal(seen.length, 0, "the id-less tools/call notification never reaches the dispatcher");
});

void test("TOOL-05: a request whose id is neither a string, number, nor null is diagnosed on stderr only, takes no reply and is never dispatched", async (t) => {
  // handleLine: parseRequest returns null for such an id, and because isRpcId(id) is false the Invalid Request reply branch is
  // skipped; the line gets the fixed stderr diagnostic "mcp: rejected invalid request" and no stdout line. This is the
  // behaviour of the code today and it differs from the ACP agent, which answers -32600 with a null id (test/acp/agent.test.ts),
  // and from JSON-RPC 2.0 section 5, which asks for a null-id error reply to a request whose id cannot be read.
  const { dispatcher, seen } = spiedDispatcher(t);
  const status = { name: "status", arguments: {} };
  const unusable = [true, { nested: 1 }, [1]].map((id) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: status }));
  const driven = await drive(dispatcher, [...unusable, toolRequest(4, "status", {})]);
  assert.equal(driven.stdoutLines.length, 1, "the three unusable-id requests take no reply; only the valid request is answered");
  assert.equal(parseLine(driven.stdoutLines[0] as string)["id"], 4);
  assert.equal(driven.stderr, "mcp: rejected invalid request\n".repeat(3), "each unusable-id request is diagnosed once, with fixed text");
  assert.deepEqual(seen, [{ status: {} }], "only the valid request reached the dispatcher");
});

void test("TOOL-05: closing stdin shuts the server down without hanging", async (t) => {
  const h = makeHarness(t);
  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new PassThrough();
  const server = createMcpServer(h.dispatcher, input, output, stderr);
  input.end();
  await boundedWait(server.closed, "server after stdin closed");
});

// ---- Protocol eras and result shapes (docs/integration/mcp.md, "Protocol eras and result shapes") ------------------------

const MODERN_META = { [META_PROTOCOL_VERSION]: MCP_MODERN_VERSION };
const CLIENT = { name: "test-client", version: "0" };
const TOOL_NAMES = ["exec", "run_code", "read", "write", "edit", "list", "status", "retry", "checkpoint_create", "checkpoint_restore", "checkpoint_list", "rollback", "heal", "skills_list", "skills_read", "lessons_search", "lessons_read", "kb_search", "git"];

// The version the manifest declares, read here independently of the code under test (the release job rewrites it).
function manifestVersion(): string {
  const manifest: unknown = JSON.parse(readFileSync("package.json", "utf8"));
  assert.ok(typeof manifest === "object" && manifest !== null && "version" in manifest && typeof manifest.version === "string");
  return manifest.version;
}

function resultRecord(line: string | undefined): Record<string, unknown> {
  return resultOf(line as string) as Record<string, unknown>;
}

// The reply lines ordered by request id. A tools/call runs beside the lines behind it, so replies may arrive in another order.
function byId(lines: readonly string[]): string[] {
  return [...lines].sort((a, b) => Number(parseLine(a)["id"]) - Number(parseLine(b)["id"]));
}

// The ToolOutcome inside a tools/call result.
function structuredOf(line: string | undefined): Record<string, unknown> {
  const outcome = resultRecord(line)["structuredContent"];
  assert.ok(typeof outcome === "object" && outcome !== null, "the result carries structuredContent");
  return outcome as Record<string, unknown>;
}

function errorOf(line: string | undefined): unknown {
  return parseLine(line as string)["error"];
}

// The names of the tools in a tools/list result.
function namesOf(list: Record<string, unknown>): string[] {
  const tools = list["tools"];
  assert.ok(Array.isArray(tools), "the result lists tools");
  return tools.map((tool: unknown) => {
    assert.ok(typeof tool === "object" && tool !== null && "name" in tool && typeof tool.name === "string");
    return tool.name;
  });
}

// The one text block of a tools/call result, which is what a host shows to the model.
function textOf(result: Record<string, unknown>): string {
  const content = result["content"];
  assert.ok(Array.isArray(content) && content.length === 1, "the result carries exactly one content block");
  const block: unknown = content[0];
  assert.ok(typeof block === "object" && block !== null && "type" in block && block.type === "text");
  assert.ok("text" in block && typeof block.text === "string");
  return block.text;
}

void test("TOOL-05: server/discover answers a DiscoverResult that lists both eras and carries the package version", async (t) => {
  const h = makeHarness(t);
  const driven = await drive(h.dispatcher, [request(1, "server/discover", { _meta: MODERN_META })]);
  assert.equal(driven.stdoutLines.length, 1);
  const result = resultRecord(driven.stdoutLines[0]);
  assert.equal(result["resultType"], "complete");
  assert.deepEqual(result["supportedVersions"], [...MCP_SUPPORTED_VERSIONS]);
  assert.deepEqual(result["supportedVersions"], ["2026-07-28", "2025-11-25", "2025-06-18"]);
  assert.deepEqual(result["capabilities"], { tools: {} });
  assert.equal(typeof result["ttlMs"], "number");
  assert.equal(result["cacheScope"], "public");
  assert.deepEqual(result["_meta"], {
    "io.modelcontextprotocol/serverInfo": { name: "agent-realm", version: manifestVersion() },
  });
  assert.equal(result["protocolVersion"], undefined, "the legacy field is not part of a DiscoverResult");
});

void test("TOOL-05: initialize answers the requested legacy revision, and the newest legacy one for any other request", async (t) => {
  const h = makeHarness(t);
  const asked = ["2025-06-18", "2025-11-25", "2024-11-05", "2026-07-28"];
  const driven = await drive(
    h.dispatcher,
    asked.map((protocolVersion, index) => request(index + 1, "initialize", { protocolVersion, capabilities: {}, clientInfo: CLIENT })),
  );
  assert.equal(driven.stdoutLines.length, asked.length);
  const answered = driven.stdoutLines.map((line) => resultRecord(line)["protocolVersion"]);
  assert.deepEqual(answered, ["2025-06-18", "2025-11-25", "2025-11-25", "2025-11-25"]);
  const first = resultRecord(driven.stdoutLines[0]);
  assert.deepEqual(first["capabilities"], { tools: {} });
  assert.deepEqual(first["serverInfo"], { name: "agent-realm", version: manifestVersion() });
  assert.equal(first["resultType"], undefined, "a legacy handshake answer carries no resultType");
});

void test("TOOL-05: initialize without a string protocolVersion is invalid params", async (t) => {
  const h = makeHarness(t);
  const driven = await drive(h.dispatcher, [request(1, "initialize", { capabilities: {} }), request(2, "initialize", "nope")]);
  assert.deepEqual(errorOf(driven.stdoutLines[0]), { code: -32602, message: "Invalid params" });
  assert.deepEqual(errorOf(driven.stdoutLines[1]), { code: -32602, message: "Invalid params" });
});

void test("TOOL-05: after an initialize handshake a request without modern _meta is served in the legacy shape", async (t) => {
  const h = makeHarness(t);
  const driven = await drive(h.dispatcher, [
    request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: CLIENT }),
    request(2, "tools/list", {}),
    toolRequest(3, "status", {}),
    request(4, "ping", {}),
  ]);
  assert.equal(driven.stdoutLines.length, 4);
  const replies = byId(driven.stdoutLines);
  const list = resultRecord(replies[1]);
  assert.deepEqual(Object.keys(list), ["tools"], "a legacy tools/list result is just the tools");
  assert.deepEqual(namesOf(list), TOOL_NAMES);
  const call = resultRecord(replies[2]);
  assert.equal(call["resultType"], undefined, "a legacy tool result carries no resultType");
  assert.equal(call["isError"], false);
  const outcome = structuredOf(replies[2]);
  assert.equal(outcome["outcome"], "done");
  assert.equal(outcome["tool"], "status");
  assert.deepEqual(JSON.parse(textOf(call)), outcome, "the text block is the serialised outcome, which is what the model reads");
  assert.deepEqual(resultRecord(replies[3]), {}, "the legacy revisions define ping");
});

void test("TOOL-05: a request that names the modern revision in _meta is served statelessly in the modern shape, even after a legacy handshake", async (t) => {
  const h = makeHarness(t);
  const driven = await drive(h.dispatcher, [
    request(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: CLIENT }),
    request(2, "tools/list", { _meta: MODERN_META }),
    request(3, "tools/call", { name: "status", arguments: {}, _meta: MODERN_META }),
    request(4, "ping", { _meta: MODERN_META }),
  ]);
  assert.equal(driven.stdoutLines.length, 4);
  const replies = byId(driven.stdoutLines);
  const list = resultRecord(replies[1]);
  assert.equal(list["resultType"], "complete");
  assert.equal(typeof list["ttlMs"], "number");
  assert.equal(list["cacheScope"], "public");
  assert.deepEqual(namesOf(list), TOOL_NAMES);
  const call = resultRecord(replies[2]);
  assert.equal(call["resultType"], "complete");
  assert.equal(call["isError"], false);
  assert.equal(structuredOf(replies[2])["outcome"], "done");
  assert.deepEqual(JSON.parse(textOf(call)), structuredOf(replies[2]));
  assert.deepEqual(errorOf(replies[3]), { code: -32601, message: "Method not found" }, "the modern schema has no ping");
});

void test("TOOL-05: a client that sends neither a handshake nor _meta is served in the server's own (modern) revision", async (t) => {
  const h = makeHarness(t);
  const driven = await drive(h.dispatcher, [request(1, "tools/list", {}), toolRequest(2, "status", {})]);
  assert.equal(resultRecord(driven.stdoutLines[0])["resultType"], "complete");
  assert.equal(resultRecord(driven.stdoutLines[1])["resultType"], "complete");
});

void test("TOOL-05: a request naming an unsupported protocol version answers -32022 with the versions the server serves", async (t) => {
  const h = makeHarness(t);
  const unsupported = { [META_PROTOCOL_VERSION]: "1900-01-01" };
  const driven = await drive(h.dispatcher, [
    request(1, "server/discover", { _meta: unsupported }),
    request(2, "tools/list", { _meta: unsupported }),
    request(3, "tools/call", { name: "status", arguments: {}, _meta: unsupported }),
  ]);
  assert.equal(driven.stdoutLines.length, 3);
  for (const line of driven.stdoutLines) {
    assert.deepEqual(errorOf(line), {
      code: UNSUPPORTED_PROTOCOL_VERSION,
      message: "Unsupported protocol version",
      data: { supported: [...MCP_SUPPORTED_VERSIONS], requested: "1900-01-01" },
    });
  }
  assert.equal(UNSUPPORTED_PROTOCOL_VERSION, -32022);
});

void test("TOOL-05: a protocol version in _meta that is not a string is invalid params", async (t) => {
  const h = makeHarness(t);
  const driven = await drive(h.dispatcher, [request(1, "tools/list", { _meta: { [META_PROTOCOL_VERSION]: 20260728 } })]);
  assert.deepEqual(errorOf(driven.stdoutLines[0]), { code: -32602, message: "Invalid params" });
});

void test("TOOL-05: the tool descriptors the server lists are the ones the module exports", async (t) => {
  const h = makeHarness(t);
  const driven = await drive(h.dispatcher, [request(1, "tools/list", {})]);
  assert.deepEqual(resultRecord(driven.stdoutLines[0])["tools"], JSON.parse(JSON.stringify(MCP_TOOL_DESCRIPTORS)));
});

// ---- Tool annotations in both eras (MCPA-01, MCPA-02) ----------------------------------------------------------------------
// The hints are for a host that chooses to use them; nothing in src reads them (D-29-01). These tests read the real wire.

// The reply lines of a legacy session: the handshake, then tools/list with no _meta.
async function legacyTools(t: TestContext, version: string): Promise<{ list: Record<string, unknown>; tools: unknown }> {
  const h = makeHarness(t);
  const driven = await drive(h.dispatcher, [
    request(1, "initialize", { protocolVersion: version, capabilities: {}, clientInfo: CLIENT }),
    request(2, "tools/list", {}),
  ]);
  assert.equal(resultRecord(driven.stdoutLines[0])["protocolVersion"], version);
  const list = resultRecord(driven.stdoutLines[1]);
  return { list, tools: list["tools"] };
}

async function modernTools(t: TestContext): Promise<{ list: Record<string, unknown>; tools: unknown }> {
  const h = makeHarness(t);
  const driven = await drive(h.dispatcher, [request(1, "tools/list", { _meta: MODERN_META })]);
  const list = resultRecord(driven.stdoutLines[0]);
  return { list, tools: list["tools"] };
}

void test("MCPA-01: a legacy tools/list carries the pinned title and annotations for every tool", async (t) => {
  const { list, tools } = await legacyTools(t, "2025-06-18");
  assert.deepEqual(annotationViolations(tools), []);
  assert.deepEqual(Object.keys(list), ["tools"], "the legacy result is still just the tools");
});

void test("MCPA-01: a legacy 2025-11-25 session carries the same objects", async (t) => {
  const { list, tools } = await legacyTools(t, "2025-11-25");
  assert.deepEqual(annotationViolations(tools), []);
  assert.deepEqual(Object.keys(list), ["tools"]);
});

void test("MCPA-01: a modern tools/list carries the pinned title and annotations for every tool", async (t) => {
  const { list, tools } = await modernTools(t);
  assert.deepEqual(annotationViolations(tools), []);
  assert.equal(list["resultType"], "complete");
  assert.equal(typeof list["ttlMs"], "number");
  assert.equal(list["cacheScope"], "public");
});

void test("MCPA-01: both eras list identical tool objects", async (t) => {
  const legacy = await legacyTools(t, "2025-11-25");
  const older = await legacyTools(t, "2025-06-18");
  const modern = await modernTools(t);
  assert.deepEqual(legacy.tools, modern.tools);
  assert.deepEqual(older.tools, modern.tools);
});

void test("MCPA-02: a mutated wire descriptor is reported", async (t) => {
  const { tools } = await modernTools(t);
  assert.ok(Array.isArray(tools), "the result lists tools");
  const mutated = (tools as Record<string, unknown>[]).map((tool) => {
    if (tool["name"] !== "write") {
      return tool;
    }
    return { ...tool, annotations: { ...(tool["annotations"] as Record<string, unknown>), readOnlyHint: true } };
  });
  const violations = annotationViolations(mutated);
  assert.ok(
    violations.some((message) => message.startsWith("write:")),
    `a wire-level flip of write is reported: ${violations.join(" | ")}`,
  );
});

void test("MCPA-01: a read-only hint relaxes nothing", async (t) => {
  const h = makeHarness(t);
  const driven = await drive(h.dispatcher, [
    toolRequest(1, "read", { path: "../outside", maxBytes: 10 }),
    toolRequest(2, "list", { path: "../outside", depth: 1 }),
    toolRequest(3, "exec", { shell: true, script: "id" }),
  ]);
  assert.equal(driven.stdoutLines.length, 3);
  // Concurrent tools/call replies may arrive out of order; each is keyed by its request id.
  const byId = [...driven.stdoutLines].sort((a, b) => Number(parseLine(a)["id"]) - Number(parseLine(b)["id"]));
  const expected = ["SCHEMA_INVALID", "SCHEMA_INVALID", "SHELL_NOT_ALLOWED"] as const;
  expected.forEach((code, index) => {
    const result = resultRecord(byId[index]);
    assert.equal(result["isError"], true, `call ${String(index + 1)} is a tool failure`);
    const outcome = structuredOf(byId[index]);
    assert.equal(outcome["outcome"], "refused");
    assert.equal(outcome["code"], code);
    assert.equal(outcome["retryable"], ERROR_CATALOGUE[code].retryable);
  });
  assert.equal(h.runs.length, 0, "the runner was never invoked");
});

void test("TOOL-05: each of the six tools routes to ToolDispatcher.call with the ToolCall map unchanged", async (t) => {
  const h = makeHarness(t);
  const seen: unknown[] = [];
  const spy: McpDispatcher = {
    call: (raw: unknown) => {
      seen.push(raw);
      return h.dispatcher.call(raw);
    },
  };
  const expected = [
    { exec: { argv: [...WORKLOAD] } },
    { read: { path: "doc.txt", maxBytes: 1024 } },
    { write: { path: "mcp-out.txt", content: "mcp" } },
    { list: { path: ".", depth: 1 } },
    { status: {} },
    { retry: {} },
  ];
  const lines = [
    request(0, "server/discover", {}),
    ...expected.map((call, index) => {
      const name = Object.keys(call)[0] as string;
      const args = (call as Record<string, unknown>)[name];
      return toolRequest(index + 1, name, args);
    }),
  ];
  const driven = await drive(spy, lines);
  assert.equal(driven.stdoutLines.length, lines.length, "every request takes exactly one reply");
  assert.deepEqual(seen, expected, "the ToolCall maps cross unchanged and in order");
  const replies = driven.stdoutLines
    .slice(1)
    .sort((a, b) => Number(parseLine(a)["id"]) - Number(parseLine(b)["id"]))
    .map((line) => structuredOf(line));
  const tools = ["exec", "read", "write", "list", "status", "retry"];
  for (let index = 0; index < tools.length; index += 1) {
    assert.equal(replies[index]?.["outcome"], "done", `expected a done ${String(tools[index])}`);
    assert.equal(replies[index]?.["tool"], tools[index]);
  }
});

void test("TOOL-05: a dispatcher refusal surfaces the catalogue code in the reply envelope", async (t) => {
  const h = makeHarness(t);
  const driven = await drive(h.dispatcher, [toolRequest(1, "read", { path: "doc.txt" })]);
  assert.equal(driven.stdoutLines.length, 1);
  const refused = {
    outcome: "refused",
    tool: null,
    code: "SCHEMA_INVALID",
    retryable: ERROR_CATALOGUE["SCHEMA_INVALID"].retryable,
    state: "refused",
    reason: ERROR_CATALOGUE["SCHEMA_INVALID"].reason,
  };
  const result = resultRecord(driven.stdoutLines[0]);
  assert.deepEqual(result["structuredContent"], refused, "the dispatcher outcome crosses unchanged as structuredContent");
  assert.equal(result["isError"], true, "a refusal is a tool failure the model has to see");
  assert.equal(textOf(result), JSON.stringify(refused));
});

void test("TOOL-05: a RealmError thrown by the dispatcher reaches the client as a tool error result with its code and message (G-08)", async () => {
  const thrown = makeRealmError("OPENSHELL_START_FAILED", "PODMAN_MACHINE_DOWN");
  const dispatcher: McpDispatcher = { call: () => Promise.reject(thrown) };
  const driven = await drive(dispatcher, [toolRequest(1, "exec", { argv: ["true"] })]);
  assert.equal(driven.stdoutLines.length, 1);
  const body = parseLine(driven.stdoutLines[0] as string);
  assert.equal(body["error"], undefined, "a tool failure is a result, not a protocol error");
  const reason = ERROR_CATALOGUE["OPENSHELL_START_FAILED"].reason;
  assert.deepEqual(body["result"], {
    resultType: "complete",
    isError: true,
    content: [{ type: "text", text: `OPENSHELL_START_FAILED: ${reason}` }],
    structuredContent: {
      code: "OPENSHELL_START_FAILED",
      message: reason,
      retryable: ERROR_CATALOGUE["OPENSHELL_START_FAILED"].retryable,
      causeCode: "PODMAN_MACHINE_DOWN",
    },
  });
});

void test("TOOL-05: a thrown defect that is not a RealmError still answers the internal error without its message", async () => {
  const dispatcher: McpDispatcher = { call: () => Promise.reject(new Error("socket reset with secret text")) };
  const driven = await drive(dispatcher, [toolRequest(1, "status", {})]);
  assert.equal(driven.stdoutLines.length, 1);
  assert.deepEqual(parseLine(driven.stdoutLines[0] as string)["error"], { code: -32603, message: "Internal error" });
});

void test("TOOL-05: a thrown defect answers -32603 on the wire and records only the fixed tool-call diagnostic", async () => {
  const dispatcher: McpDispatcher = { call: () => Promise.reject(new Error("socket reset with secret text")) };
  const driven = await drive(dispatcher, [toolRequest(1, "status", {})]);
  assert.equal(driven.stdoutLines.length, 1);
  assert.deepEqual(parseLine(driven.stdoutLines[0] as string)["error"], { code: -32603, message: "Internal error" });
  assert.equal(driven.stderr, "mcp: tool call failed reason=internal\n");
});

void test("TOOL-05: a failing input stream rejects closed with MCP_INPUT_FAILED and writes only the fixed diagnostic", async () => {
  const dispatcher: McpDispatcher = { call: () => Promise.reject(new Error("not reached")) };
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
  input.destroy(new Error("read EIO with secret text"));
  await assert.rejects(server.closed, (error: unknown) => error instanceof RealmError && error.code === "MCP_INPUT_FAILED");
  assert.deepEqual(stderrChunks, ["mcp: input stream failed\n"]);
});

void test("TOOL-05: the surface calls no dispatcher member except call (P5-D11)", async (t) => {
  const h = makeHarness(t);
  const touched = new Set<string | symbol>();
  const recording = new Proxy(h.dispatcher, {
    get(target, property) {
      touched.add(property);
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  const driven = await drive(recording, [
    toolRequest(1, "status", {}),
    toolRequest(2, "write", { path: "surface.txt", content: "via call" }),
  ]);
  assert.equal(driven.stdoutLines.length, 2, "two tool calls take two replies");
  assert.deepEqual([...touched].map(String), ["call"], "the surface touched no dispatcher member but call");
});

void test("TOOL-05: a stdio-client-shaped driver completes status and write calls end to end", async (t) => {
  const h = makeHarness(t);
  const statusCall = { status: {} };
  const writeCall = { write: { path: "e2e.txt", content: "hello" } };
  const expectedStatus = await h.dispatcher.call(statusCall);
  const expectedWrite = await h.dispatcher.call(writeCall);
  const driven = await drive(h.dispatcher, [
    request(1, "server/discover", {}),
    toolRequest(2, "status", {}),
    toolRequest(3, "write", { path: "e2e.txt", content: "hello" }),
  ]);
  assert.equal(driven.stdoutLines.length, 3, "probe plus two tool calls take three replies");
  const byId = [...driven.stdoutLines].sort((a, b) => Number(parseLine(a)["id"]) - Number(parseLine(b)["id"]));
  assert.deepEqual(structuredOf(byId[1]), expectedStatus);
  assert.deepEqual(structuredOf(byId[2]), expectedWrite);
  assert.equal(readFileSync(join(h.ws, "e2e.txt"), "utf8"), "hello");
});

void test("TOOL-05: the status reply carries the shared displayStatus label, not a server-invented label", async (t) => {
  const h = makeHarness(t);
  const driven = await drive(h.dispatcher, [toolRequest(1, "status", {})]);
  assert.equal(driven.stdoutLines.length, 1);
  const outcome = structuredOf(driven.stdoutLines[0]);
  assert.equal(outcome["outcome"], "done");
  assert.equal(outcome["tool"], "status");
  const value = outcome["value"] as Record<string, unknown>;
  const display = value["display"] as Record<string, unknown>;
  assert.equal(display["label"], STATUS_LABELS.active);
  assert.equal(display["label"], "realm active");
});

void test("TOOL-05: a thrown RealmError is a tool error without resultType in the legacy era", async () => {
  const thrown = makeRealmError("OPENSHELL_START_FAILED");
  const dispatcher: McpDispatcher = { call: () => Promise.reject(thrown) };
  const driven = await drive(dispatcher, [
    request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: CLIENT }),
    toolRequest(2, "exec", { argv: ["true"] }),
  ]);
  const result = resultRecord(driven.stdoutLines[1]);
  assert.equal(result["resultType"], undefined);
  assert.equal(result["isError"], true);
  assert.equal(structuredOf(driven.stdoutLines[1])["code"], "OPENSHELL_START_FAILED");
});

// MULTI-05 (plan 11 T2): one daemon, two projects. An MCP server dispatching through a project's client writes into that project,
// and its write is audited in that session's file and in no other.
void test("MCP on two projects: each server's write lands in its own project and its own session's audit file (MULTI-05)", async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-mcp-two-")));
  const root = join(base, "root");
  const a = join(root, "a");
  const b = join(root, "b");
  mkdirSync(a, { recursive: true });
  mkdirSync(b, { recursive: true });
  // The servers here dispatch through tokenless clients and the test is not about tokens, so the daemon runs with capabilityTokens off.
  const fixture = await startRealmDaemon({ stateDir: join(base, "state"), workspace: root, mode: "advisory", capabilityTokens: "off" });
  t.after(async () => {
    for (const project of [a, b]) {
      await fixture.release(project).catch(() => undefined);
    }
    rmSync(base, { recursive: true, force: true });
  });
  await fixture.up(a);
  await fixture.up(b);

  const driveA = await drive(fixture.connectFor(a), [toolRequest(1, "write", { path: "a-doc.txt", content: "from a" })]);
  assert.equal(driveA.stdoutLines.length, 1, "A's write gets one reply");
  const replyA = resultRecord(driveA.stdoutLines[0]);
  assert.equal(parseLine(driveA.stdoutLines[0] as string)["id"], 1);
  assert.equal(replyA["isError"], false, "A's write is answered without an error");
  assert.equal(structuredOf(driveA.stdoutLines[0])["outcome"], "done", "A's write succeeds");
  const driveB = await drive(fixture.connectFor(b), [toolRequest(1, "write", { path: "b-doc.txt", content: "from b" })]);
  assert.equal(driveB.stdoutLines.length, 1, "B's write gets one reply");
  const replyB = resultRecord(driveB.stdoutLines[0]);
  assert.equal(parseLine(driveB.stdoutLines[0] as string)["id"], 1);
  assert.equal(replyB["isError"], false, "B's write is answered without an error");
  assert.equal(structuredOf(driveB.stdoutLines[0])["outcome"], "done", "B's write succeeds");

  assert.equal(readFileSync(join(a, "a-doc.txt"), "utf8"), "from a");
  assert.equal(readFileSync(join(b, "b-doc.txt"), "utf8"), "from b");
  assert.equal(existsSync(join(a, "b-doc.txt")), false, "B's write is not in A");
  assert.equal(existsSync(join(b, "a-doc.txt")), false, "A's write is not in B");
  const linesOf = (project: string): { readonly path?: string }[] =>
    readFileSync(join(base, "state", "audit", `${sessionIdOfWorkspace(project)}.jsonl`), "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { readonly path?: string });
  assert.ok(linesOf(a).some((line) => line.path === "a-doc.txt"), "A's audit file holds A's write");
  assert.equal(linesOf(a).some((line) => line.path === "b-doc.txt"), false, "A's audit file holds no line of B");
  assert.ok(linesOf(b).some((line) => line.path === "b-doc.txt"), "B's audit file holds B's write");
  assert.equal(linesOf(b).some((line) => line.path === "a-doc.txt"), false, "B's audit file holds no line of A");
});

void test("V15-CONC: two tools/call requests overlap and each reply carries its own id", async (t) => {
  const h = makeHarness(t);
  // The barrier opens only when the second call has entered, so a server that awaits each
  // request before reading the next line deadlocks and drive's bounded wait fails the test.
  let entered = 0;
  let active = 0;
  let maxActive = 0;
  let openGate: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    openGate = resolve;
  });
  const barrier: McpDispatcher = {
    call: async (raw: unknown, context): Promise<ToolOutcome> => {
      entered += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (entered === 2) {
        openGate?.();
      }
      await gate;
      active -= 1;
      return h.dispatcher.call(raw, context);
    },
  };
  const driven = await drive(barrier, [
    toolRequest(1, "exec", { argv: [...WORKLOAD] }),
    toolRequest(2, "exec", { argv: [...WORKLOAD] }),
  ]);
  assert.equal(maxActive, 2, "both exec calls were in flight simultaneously");
  assert.equal(driven.stdoutLines.length, 2, "each call takes exactly one reply");
  const ids = driven.stdoutLines.map((line) => parseLine(line)["id"]).sort();
  assert.deepEqual(ids, [1, 2], "the replies carry the two request ids");
  for (const line of driven.stdoutLines) {
    assert.equal(structuredOf(line)["outcome"], "done");
  }
});
