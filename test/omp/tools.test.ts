import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { ToolCall } from "../../src/contract/validate.js";
import { makeRealmError } from "../../src/core/errors.js";
import type { StateSnapshot } from "../../src/core/state-machine.js";
import type { ToolOutcome } from "../../src/tools/dispatch.js";
import {
  PASS_THROUGH_HOST_TOOLS,
  READ_ONLY_HOST_TOOLS,
  REALM_TOOL_NAMES,
  DEFAULT_PLUGIN_TOOL_PATTERNS,
  failClosedToolNames,
  isPluginToolAllowed,
  planHostTools,
  realmToolDefinitions,
  sameToolNames,
  type HostPosture,
  type HostToolDefinition,
  type HostToolResult,
} from "../../src/omp/tools.js";
import { LIFECYCLE_CONTRACT_VERSION } from "../../src/core/lifecycle-contract.js";

// OMPX-02 and OMPX-03: the Realm tool definitions and the fail-closed allowlist (src/omp/tools.ts). The daemon is a
// stub that records each frozen ToolCall; the real dispatcher and its validation are covered by their own suites.

// The names Omp 18.12.6 reports once the Realm tools are registered: the built-ins, with the Realm read, write and edit in
// place of the built-ins of the same name (docs/integration/omp.md, Enforcement spike S1, S2a and S6), and the other
// Realm tools under their own names.
const OMP_NAMES_WITH_REALM_TOOLS = [
  "ask",
  "ast_edit",
  "bash",
  "debug",
  "edit",
  "eval",
  "glob",
  "grep",
  "lsp",
  "task",
  "todo",
  "web_search",
  "wait",
  "exec",
  "run_code",
  "list",
  "read",
  "status",
  "write",
  "checkpoint_create",
  "checkpoint_list",
  "checkpoint_restore",
  "rollback",
  "realm_edit",
  "skills_list",
  "skills_read",
  "lessons_search",
  "lessons_read",
  "kb_search",
];

const ACTIVE_SNAPSHOT: StateSnapshot = { contractVersion: LIFECYCLE_CONTRACT_VERSION, 
  state: "active",
  reason: "container running",
  lastTransitionAt: "2026-10-30T09:00:00.000Z",
};

const REFUSAL: ToolOutcome = { outcome: "refused", tool: null, code: "SCHEMA_INVALID", retryable: false };

function definitionNamed(defs: readonly HostToolDefinition[], name: string): HostToolDefinition {
  const found = defs.find((tool) => tool.name === name);
  assert.ok(found !== undefined, `${name} is defined`);
  return found;
}

void test("OMPX-02: the Realm tool names are the sixteen model tools, with no glob, no retry and no heal", () => {
  assert.deepEqual([...REALM_TOOL_NAMES], ["exec", "run_code", "read", "write", "realm_edit", "list", "status", "checkpoint_create", "checkpoint_restore", "checkpoint_list", "rollback", "skills_list", "skills_read", "lessons_search", "lessons_read", "kb_search"]);
  const names: readonly string[] = REALM_TOOL_NAMES;
  assert.ok(!names.includes("glob"), "no glob tool");
  assert.ok(!names.includes("retry"), "retry is the realm-retry command, not a tool");
  assert.ok(!names.includes("heal"), "heal is the realm-heal command, not a tool");
});

void test("OMPX-02: realmToolDefinitions defines one tool per Realm name, with its approval tier and a schema hint", () => {
  const defs = realmToolDefinitions(() => Promise.resolve(REFUSAL));
  assert.deepEqual(
    defs.map((tool) => tool.name),
    ["exec", "run_code", "read", "write", "list", "status", "realm_edit", "checkpoint_create", "checkpoint_restore", "checkpoint_list", "rollback", "skills_list", "skills_read", "lessons_search", "lessons_read", "kb_search", "bash"],
  );
  assert.deepEqual(Object.fromEntries(defs.map((tool) => [tool.name, tool.approval])), {
    exec: "exec",
    run_code: "exec",
    read: "read",
    write: "write",
    realm_edit: "write",
    bash: "exec",
    list: "read",
    status: "read",
    checkpoint_create: "write",
    checkpoint_restore: "write",
    checkpoint_list: "read",
    rollback: "write",
    skills_list: "read",
    skills_read: "read",
    lessons_search: "read",
    lessons_read: "read",
    kb_search: "read",
  });
  for (const tool of defs) {
    assert.equal(tool.loadMode, "essential", `${tool.name} is offered to the model`);
    assert.equal(tool.label, `Realm ${tool.name}`);
    assert.equal(tool.parameters["type"], "object");
    assert.equal(tool.parameters["additionalProperties"], false, `${tool.name} names no unknown key`);
  }
  assert.deepEqual(definitionNamed(defs, "read").parameters["required"], ["path", "maxBytes"]);
  assert.deepEqual(definitionNamed(defs, "write").parameters["required"], ["path", "content"]);
  assert.deepEqual(definitionNamed(defs, "realm_edit").parameters["required"], ["path", "find", "replace"]);
  assert.deepEqual(definitionNamed(defs, "list").parameters["required"], ["path", "depth"]);
  assert.deepEqual(definitionNamed(defs, "run_code").parameters["required"], ["language"]);
});

void test("OMPX-02: each Realm tool sends its input under its own key as one frozen ToolCall, and status sends an empty input", async () => {
  const sent: ToolCall[] = [];
  const defs = realmToolDefinitions((call) => {
    sent.push(call);
    return Promise.resolve(REFUSAL);
  });
  await definitionNamed(defs, "exec").execute("call-1", { argv: ["ls"] });
  await definitionNamed(defs, "read").execute("call-2", { path: "a.txt", maxBytes: 4 });
  await definitionNamed(defs, "write").execute("call-3", { path: "a.txt", content: "x", ifMatchSha256: "a".repeat(64) });
  await definitionNamed(defs, "list").execute("call-4", { path: ".", depth: 0 });
  await definitionNamed(defs, "status").execute("call-5", {});
  await definitionNamed(defs, "run_code").execute("call-6", { language: "python", code: "print(1)", args: ["a"] });
  assert.deepEqual(sent, [
    { exec: { argv: ["ls"] } },
    { read: { path: "a.txt", maxBytes: 4 } },
    { write: { path: "a.txt", content: "x", ifMatchSha256: "a".repeat(64) } },
    { list: { path: ".", depth: 0 } },
    { status: {} },
    { run_code: { language: "python", code: "print(1)", args: ["a"] } },
  ]);
  for (const call of sent) {
    assert.equal(Object.keys(call).length, 1, "a ToolCall has exactly one key, the tool name");
  }
});

void test("OMPX-02: an absolute path inside the workspace reaches the daemon relative, and a path outside it unchanged", async () => {
  const sent: ToolCall[] = [];
  const record = (call: ToolCall): Promise<ToolOutcome> => {
    sent.push(call);
    return Promise.resolve(REFUSAL);
  };
  const defs = realmToolDefinitions(record, undefined, () => "/home/u/project/");
  await definitionNamed(defs, "read").execute("call-1", { path: "/home/u/project/src/a.ts", maxBytes: 4 });
  await definitionNamed(defs, "write").execute("call-2", { path: "/workspace/out.txt", content: "x" });
  await definitionNamed(defs, "list").execute("call-3", { path: "/home/u/project", depth: 0 });
  await definitionNamed(defs, "realm_edit").execute("call-4", { path: "/home/u/project-two/a.ts", find: "a", replace: "b" });
  // A session under /workspace takes no mount alias: it would retarget a host path outside the session into it.
  const nested = realmToolDefinitions(record, undefined, () => "/workspace/proj");
  await definitionNamed(nested, "read").execute("call-5", { path: "/workspace/proj-two/a.ts", maxBytes: 4 });
  await definitionNamed(nested, "read").execute("call-6", { path: "/workspace/proj/a.ts", maxBytes: 4 });
  assert.deepEqual(sent, [
    { read: { path: "src/a.ts", maxBytes: 4 } },
    { write: { path: "out.txt", content: "x" } },
    { list: { path: ".", depth: 0 } },
    { edit: { path: "/home/u/project-two/a.ts", find: "a", replace: "b" } },
    { read: { path: "/workspace/proj-two/a.ts", maxBytes: 4 } },
    { read: { path: "a.ts", maxBytes: 4 } },
  ]);
});

void test("OMPX-02: a done outcome is a success result, and a refusal is an error result; both carry the outcome as JSON text", async () => {
  const done: ToolOutcome = { outcome: "done", tool: "retry", value: ACTIVE_SNAPSHOT };
  const ok = await definitionNamed(realmToolDefinitions(() => Promise.resolve(done)), "status").execute("call-1", {});
  assert.equal(ok.isError, false);
  assert.deepEqual(ok.details, done);
  assert.deepEqual(ok.content, [{ type: "text", text: JSON.stringify(done) }]);

  const refused = await definitionNamed(realmToolDefinitions(() => Promise.resolve(REFUSAL)), "write").execute("call-2", {});
  assert.equal(refused.isError, true);
  assert.deepEqual(refused.details, REFUSAL);
});

void test("OMPX-02: a RealmError from the daemon keeps its catalogue code and cause, and any other failure is refused as REALM_NOT_ACTIVE", async () => {
  const realm = realmToolDefinitions(() => Promise.reject(makeRealmError("POLICY_DENIED", "SHELL_NOT_ALLOWED")));
  const denied = await definitionNamed(realm, "exec").execute("call-1", { argv: ["ls"] });
  assert.deepEqual(denied.details, {
    outcome: "refused",
    tool: "exec",
    code: "POLICY_DENIED",
    retryable: false,
    causeCode: "SHELL_NOT_ALLOWED",
  });
  assert.equal(denied.isError, true);

  const other = realmToolDefinitions(() => Promise.reject(new TypeError("the socket closed")));
  const lost = await definitionNamed(other, "list").execute("call-2", { path: ".", depth: 0 });
  assert.deepEqual(lost.details, { outcome: "refused", tool: "list", code: "REALM_NOT_ACTIVE", retryable: true });
});

void test("OMPX-03: failClosedToolNames keeps bash, the read-only and agent-control built-ins and the Realm tools, and removes every other name", () => {
  assert.deepEqual(failClosedToolNames(OMP_NAMES_WITH_REALM_TOOLS).sort(), [
    "ask",
    "bash",
    "checkpoint_create",
    "checkpoint_list",
    "checkpoint_restore",
    "exec",
    "glob",
    "grep",
    "kb_search",
    "lessons_read",
    "lessons_search",
    "list",
    "read",
    "realm_edit",
    "rollback",
    "run_code",
    "skills_list",
    "skills_read",
    "status",
    "task",
    "todo",
    "wait",
    "write",
  ]);
  assert.deepEqual(failClosedToolNames(["bash", "bash", "edit", "web_search"]), ["bash"]);
});

void test("P107: fail-closed keeps MCP tools and operator-listed plugin names, never a host shell or a Realm tool name", () => {
  const registered = ["bash", "edit", "mcp__linear_list_issues", "web_search", "my_plugin_tool", "my_other_tool"];
  assert.deepEqual(failClosedToolNames(registered), ["bash", "mcp__linear_list_issues"]);
  assert.deepEqual(failClosedToolNames(registered, ["mcp__*", "my_plugin_tool", "my_other_*"]), [
    "bash",
    "mcp__linear_list_issues",
    "my_plugin_tool",
    "my_other_tool",
  ]);
  assert.equal(isPluginToolAllowed("bash", ["*", "bash", "ba*"]), false);
  assert.equal(isPluginToolAllowed("write", ["write", "wr*"]), false);
  assert.equal(isPluginToolAllowed("edit", ["edit", "e*"]), false);
  assert.equal(isPluginToolAllowed("mcp__x_y", DEFAULT_PLUGIN_TOOL_PATTERNS), true);
});

void test("OMPX-03: sameToolNames compares the set of names, not their order, and counts a duplicate as a difference", () => {
  assert.equal(sameToolNames(["b", "a"], ["a", "b"]), true);
  assert.equal(sameToolNames(["a"], ["a", "b"]), false);
  assert.equal(sameToolNames(["a", "a"], ["a"]), false);
});

void test("OMPX-02: the pass-through names are the Realm tools, the read-only built-ins and retry", () => {
  assert.deepEqual([...READ_ONLY_HOST_TOOLS].sort(), ["ask", "glob", "grep", "todo", "wait"]);
  assert.deepEqual([...PASS_THROUGH_HOST_TOOLS].sort(), [
    "ask",
    "checkpoint_create",
    "checkpoint_list",
    "checkpoint_restore",
    "exec",
    "glob",
    "grep",
    "kb_search",
    "lessons_read",
    "lessons_search",
    "list",
    "read",
    "realm_edit",
    "retry",
    "rollback",
    "run_code",
    "skills_list",
    "skills_read",
    "status",
    "task",
    "todo",
    "wait",
    "write",
    "yield",
  ]);
});

// OMPX-03, OMPX-04 and P16 (c, d): the plan the host tool set is brought to, for a policy mode, from what Omp reports now.
void test("B1 and B9: advisory plans every tool Omp reports, the Realm write included, and owes nothing", () => {
  const plan = planHostTools("advisory", OMP_NAMES_WITH_REALM_TOOLS, OMP_NAMES_WITH_REALM_TOOLS, []);
  assert.deepEqual(sortedOf(plan.wanted), sortedOf(OMP_NAMES_WITH_REALM_TOOLS));
  assert.ok(plan.wanted.includes("write"), "the Realm write is wanted whatever the realm state");
  assert.deepEqual(plan.owed, []);
});

void test("OMPX-03: fail-closed plans the allowlist and owes every other registered tool it removes", () => {
  const plan = planHostTools("fail-closed", OMP_NAMES_WITH_REALM_TOOLS, OMP_NAMES_WITH_REALM_TOOLS, []);
  assert.deepEqual(sortedOf(plan.wanted), sortedOf(failClosedToolNames(OMP_NAMES_WITH_REALM_TOOLS)));
  assert.ok(plan.owed.includes("web_search"), "web_search is owed");
  assert.ok(!plan.owed.includes("bash"), "bash is kept, so it is not owed");
  assert.ok(!plan.owed.includes("write"), "the Realm write is kept, not owed");
  assert.ok(!plan.owed.includes("realm_edit"), "the Realm edit is kept like the write, not owed");
  assert.ok(plan.owed.includes("edit"), "the native edit is owed");
});

void test("OMPX-03: leaving fail-closed gives back the built-ins it removed", () => {
  const closed = planHostTools("fail-closed", OMP_NAMES_WITH_REALM_TOOLS, OMP_NAMES_WITH_REALM_TOOLS, []);
  const open = planHostTools("advisory", OMP_NAMES_WITH_REALM_TOOLS, closed.wanted, closed.owed);
  assert.deepEqual(sortedOf(open.wanted), sortedOf(OMP_NAMES_WITH_REALM_TOOLS));
  assert.deepEqual(open.owed, []);
});

void test("P16 (c): fail-closed plans a tool another extension adds as removed, so a drift in the same mode is restored", () => {
  const plan = planHostTools(
    "fail-closed",
    [...OMP_NAMES_WITH_REALM_TOOLS, "mcp_tool"],
    [...OMP_NAMES_WITH_REALM_TOOLS, "mcp_tool"],
    [],
  );
  assert.ok(!plan.wanted.includes("mcp_tool"), "the added tool is not wanted");
  assert.ok(plan.owed.includes("mcp_tool"), "the added tool is removed");
});

void test("P16 (d): an owed tool Omp no longer registers is not restored, so the plan never waits on a name that cannot come back", () => {
  const plan = planHostTools("advisory", ["read"], ["read"], ["bash"]);
  assert.deepEqual(plan.wanted, ["read"]);
  assert.deepEqual(plan.owed, []);
});

function sortedOf(names: readonly string[]): string[] {
  return [...names].sort();
}

// P16 (d): the fail-closed plan restores only what the extension owns, and never what the user turned off.
void test("P16 (d): fail-closed keeps a read-only built-in the user turned off, so it stays off", () => {
  const active = OMP_NAMES_WITH_REALM_TOOLS.filter((name) => name !== "glob");
  const plan = planHostTools("fail-closed", OMP_NAMES_WITH_REALM_TOOLS, active, []);
  assert.ok(!plan.wanted.includes("glob"), "glob stays off");
  assert.ok(!plan.owed.includes("glob"), "glob is not owed");
});

void test("P16 (d): fail-closed puts back a Realm tool that dropped out of the active set, and does not owe it", () => {
  const active = OMP_NAMES_WITH_REALM_TOOLS.filter((name) => name !== "write");
  const plan = planHostTools("fail-closed", OMP_NAMES_WITH_REALM_TOOLS, active, []);
  assert.ok(plan.wanted.includes("write"), "the Realm write is put back");
  assert.ok(!plan.owed.includes("write"), "the Realm write is not owed");
});

void test("P16 (d): fail-closed drops an owed tool Omp no longer registers from the owed list, and does not want it", () => {
  const registered = OMP_NAMES_WITH_REALM_TOOLS.filter((name) => name !== "edit");
  const plan = planHostTools("fail-closed", registered, registered, ["edit"]);
  assert.ok(!plan.wanted.includes("edit"), "edit is not wanted");
  assert.ok(!plan.owed.includes("edit"), "the vanished tool leaves the owed list");
});

void test("P16 (d): advisory restores the owed tools Omp still registers, and drops the one it no longer registers", () => {
  const plan = planHostTools("advisory", ["read", "bash"], ["read"], ["edit", "bash"]);
  assert.deepEqual(sortedOf(plan.wanted), ["bash", "read"]);
  assert.deepEqual(plan.owed, []);
});

void test("OMPX-03: fail-closed keeps the Realm bash and switches the Realm edit on in place of the native edit", () => {
  const registered = ["read", "bash", "edit", "realm_edit", "web_search"];
  const plan = planHostTools("fail-closed", registered, ["read", "bash", "edit", "web_search"], []);
  assert.deepEqual(sortedOf(plan.wanted), ["bash", "read", "realm_edit"]);
  assert.deepEqual(sortedOf(plan.owed), ["edit", "web_search"]);
});

void test("a session holding no mutating built-in is handed no gated Realm tool in any mode", () => {
  const registered = ["read", "grep", "edit", "eval", "exec", "run_code", "realm_edit", "rollback", "checkpoint_create", "checkpoint_restore"];
  for (const mode of ["start", "fail-closed", "advisory", "off"] as const) {
    assert.deepEqual(sortedOf(planHostTools(mode, registered, ["read", "grep", "exec", "run_code", "realm_edit", "rollback", "checkpoint_create", "checkpoint_restore"], []).wanted), ["grep", "read"], mode);
  }
});

void test("an agent whose tool list never registered edit or eval is handed no gated Realm tool", () => {
  const registered = ["read", "grep", "exec", "run_code", "realm_edit", "rollback", "checkpoint_create", "checkpoint_restore"];
  for (const mode of ["start", "fail-closed", "advisory", "off"] as const) {
    assert.deepEqual(sortedOf(planHostTools(mode, registered, ["read", "grep"], []).wanted), ["grep", "read"], mode);
  }
});

void test("off gives back the removed built-ins and drops the gated Realm tools, and a later fail-closed plan switches them on again", () => {
  const registered = ["read", "bash", "edit", "eval", "exec", "realm_edit"];
  const off = planHostTools("off", registered, ["read", "bash", "exec", "realm_edit"], ["edit", "eval"]);
  assert.deepEqual(sortedOf(off.wanted), ["bash", "edit", "eval", "read"]);
  const closed = planHostTools("fail-closed", registered, off.wanted, off.owed);
  assert.deepEqual(sortedOf(closed.wanted), ["bash", "exec", "read", "realm_edit"]);
});

// OMPX-02: the registered read renders the decoded text, then a note with the digest and the truncation flag. The digest covers
// the whole file; the content is what the daemon returned, and details.bytes is its length.
const READ_INPUT = { path: "notes.txt", maxBytes: 64 };
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// A read outcome as the daemon client hands it over. In-process content is a Uint8Array; across the connection it arrives as
// Node's JSON form of a Buffer, so the content is typed unknown and the renderer checks its shape.
function readOutcomeOf(content: unknown, sha256: string, truncated: boolean): ToolOutcome {
  return { outcome: "done", tool: "read", value: { status: "found", content: content as Uint8Array, sha256, truncated } };
}

async function renderedReadOf(outcome: ToolOutcome): Promise<HostToolResult> {
  const read = definitionNamed(realmToolDefinitions(() => Promise.resolve(outcome)), "read");
  return read.execute("call-1", READ_INPUT);
}

void test("OMPX-02: a Uint8Array read renders its UTF-8 text, then a note with the digest and truncation, and details with the metadata", async () => {
  const bytes = new TextEncoder().encode("hello wörld\n");
  const digest = sha256Hex(bytes);
  const result = await renderedReadOf(readOutcomeOf(bytes, digest, false));
  assert.equal(result.isError, false);
  assert.deepEqual(result.content, [
    { type: "text", text: "hello wörld\n" },
    { type: "text", text: `[realm read] truncated=false sha256=${digest}` },
  ]);
  assert.deepEqual(result.details, {
    outcome: "done",
    tool: "read",
    value: { status: "found", sha256: digest, truncated: false, bytes: bytes.length },
  });
});

void test("OMPX-02: a serialized Buffer read, as it arrives across the daemon connection, renders the same text and metadata", async () => {
  const wire: unknown = JSON.parse(JSON.stringify(Buffer.from("serialized\n")));
  const digest = sha256Hex(Buffer.from("serialized\n"));
  const result = await renderedReadOf(readOutcomeOf(wire, digest, false));
  assert.equal(result.isError, false);
  assert.deepEqual(result.content, [
    { type: "text", text: "serialized\n" },
    { type: "text", text: `[realm read] truncated=false sha256=${digest}` },
  ]);
  assert.deepEqual(result.details, {
    outcome: "done",
    tool: "read",
    value: { status: "found", sha256: digest, truncated: false, bytes: 11 },
  });
});

void test("OMPX-02: an empty read renders empty text, the digest of no bytes and a zero byte count, from either wire form", async () => {
  for (const content of [new Uint8Array(0), { type: "Buffer", data: [] }]) {
    const result = await renderedReadOf(readOutcomeOf(content, EMPTY_SHA256, false));
    assert.equal(result.isError, false);
    assert.deepEqual(result.content, [
      { type: "text", text: "" },
      { type: "text", text: `[realm read] truncated=false sha256=${EMPTY_SHA256}` },
    ]);
    assert.deepEqual(result.details, {
      outcome: "done",
      tool: "read",
      value: { status: "found", sha256: EMPTY_SHA256, truncated: false, bytes: 0 },
    });
  }
});

void test("OMPX-02: a truncated read renders the capped content, and its digest covers the whole file", async () => {
  const whole = new TextEncoder().encode("abcdefgh");
  const digest = sha256Hex(whole);
  const result = await renderedReadOf(readOutcomeOf(whole.subarray(0, 4), digest, true));
  assert.equal(result.isError, false);
  assert.deepEqual(result.content, [
    { type: "text", text: "abcd" },
    { type: "text", text: `[realm read] truncated=true sha256=${digest}` },
  ]);
  assert.deepEqual(result.details, {
    outcome: "done",
    tool: "read",
    value: { status: "found", sha256: digest, truncated: true, bytes: 4 },
  });
});

void test("OMPX-02: invalid UTF-8 renders each invalid sequence as U+FFFD, and the digest covers the raw bytes", async () => {
  const stray = new Uint8Array([0x61, 0xff, 0x62]);
  const strayResult = await renderedReadOf(readOutcomeOf(stray, sha256Hex(stray), false));
  assert.equal(strayResult.content[0]?.text, "a\uFFFDb");
  assert.deepEqual(strayResult.details, {
    outcome: "done",
    tool: "read",
    value: { status: "found", sha256: sha256Hex(stray), truncated: false, bytes: 3 },
  });

  const cut = new Uint8Array([0x61, 0xc3]);
  const cutResult = await renderedReadOf(readOutcomeOf(cut, sha256Hex(cut), false));
  assert.equal(cutResult.content[0]?.text, "a\uFFFD", "a sequence cut short at the end is one U+FFFD");
});

void test("OMPX-02: a serialized Buffer whose data holds a value that is not a byte is refused as SCHEMA_INVALID, never decoded", async () => {
  const wire = { type: "Buffer", data: [104, 256] };
  const result = await renderedReadOf(readOutcomeOf(wire, "0".repeat(64), false));
  assert.equal(result.isError, true);
  assert.deepEqual(result.details, {
    outcome: "refused",
    tool: "read",
    code: "SCHEMA_INVALID",
    retryable: makeRealmError("SCHEMA_INVALID").retryable,
  });
});

// ---- Calls a built-in runs: the native tool Omp hands execute as ctx.invokeTool ----

async function routed(name: string, input: unknown, posture: HostPosture): Promise<{ native: unknown[]; daemon: ToolCall[]; result: HostToolResult }> {
  const native: unknown[] = [];
  const daemon: ToolCall[] = [];
  const answer: HostToolResult = { content: [{ type: "text", text: "native" }], details: REFUSAL, isError: false };
  const defs = realmToolDefinitions(
    (call) => {
      daemon.push(call);
      return Promise.resolve(REFUSAL);
    },
    () => posture,
  );
  const result = await definitionNamed(defs, name).execute("call-1", input, undefined, undefined, {
    invokeTool: (params) => {
      native.push(params);
      return Promise.resolve(answer);
    },
  });
  return { native, daemon, result };
}

void test("with the sandbox off, read, write and bash run the native built-in and reach no daemon", async () => {
  const read = await routed("read", { path: "/etc/hostname", maxBytes: 8 }, "off");
  assert.deepEqual(read.native, [{ path: "/etc/hostname" }]);
  const write = await routed("write", { path: "a.txt", content: "x" }, "off");
  assert.deepEqual(write.native, [{ path: "a.txt", content: "x" }]);
  const bash = await routed("bash", { command: "ls" }, "off");
  assert.deepEqual(bash.native, [{ command: "ls" }]);
  for (const run of [read, write, bash]) {
    assert.deepEqual(run.daemon, []);
    assert.equal(run.result.isError, false);
  }
});

void test("a conditional write with the sandbox off is refused, never run without its condition", async () => {
  const run = await routed("write", { path: "a.txt", content: "x", ifMatchSha256: "a".repeat(64) }, "off");
  assert.deepEqual(run.native, []);
  assert.deepEqual(run.daemon, []);
  assert.equal(run.result.isError, true);
});

void test("write and bash in a session given neither built-in are refused and reach no daemon", async () => {
  const daemon: ToolCall[] = [];
  const defs = realmToolDefinitions((call) => {
    daemon.push(call);
    return Promise.reject(new Error("the daemon must not be called"));
  });
  for (const [name, input] of [["write", { path: "a.txt", content: "x" }], ["bash", { command: "ls" }]] as const) {
    // Omp hands a replacement no invokeTool when the session was not built with the native tool.
    const result = await definitionNamed(defs, name).execute("call-1", input, undefined, undefined, {});
    assert.equal(result.isError, true, name);
    assert.match(result.content[0]?.text ?? "", /POLICY_DENIED/, name);
  }
  assert.deepEqual(daemon, []);
});

void test("in the sandbox, harness URLs are read natively and everything else goes to the daemon", async () => {
  const skill = await routed("read", { path: "skill://name", maxBytes: 8 }, "sandboxed");
  assert.deepEqual(skill.native, [{ path: "skill://name" }]);
  const web = await routed("read", { path: "https://example.com/", maxBytes: 8 }, "sandboxed");
  assert.deepEqual(web.native, []);
  assert.deepEqual(web.daemon, [{ read: { path: "https://example.com/", maxBytes: 8 } }]);
  const write = await routed("write", { path: "a.txt", content: "x" }, "advisory");
  assert.deepEqual(write.native, [], "the Realm write stays the daemon's to decide under advisory");
});

void test("in the sandbox, a ; list is read natively only when every entry is a harness URL", async () => {
  const harness = await routed("read", { path: "artifact://1; local://notes.md", maxBytes: 8 }, "sandboxed");
  assert.deepEqual(harness.native, [{ path: "artifact://1; local://notes.md" }]);
  for (const path of ["local://;/etc/passwd", "local://a;https://example.com/", "skill://x;ssh://host/etc/passwd"]) {
    const run = await routed("read", { path, maxBytes: 8 }, "sandboxed");
    assert.deepEqual(run.native, [], path);
    assert.deepEqual(run.daemon, [{ read: { path, maxBytes: 8 } }]);
  }
});

void test("bash runs in the realm as bash -c when sandboxed, and natively under advisory", async () => {
  const sandboxed = await routed("bash", { command: "echo a && echo b" }, "sandboxed");
  assert.deepEqual(sandboxed.daemon, [{ exec: { argv: ["bash", "-c", "echo a && echo b"] } }]);
  assert.deepEqual(sandboxed.native, []);
  const advisory = await routed("bash", { command: "ls", cwd: "/tmp", timeout: 5 }, "advisory");
  assert.deepEqual(advisory.native, [{ command: "ls" }]);
  assert.deepEqual(advisory.daemon, []);
});
