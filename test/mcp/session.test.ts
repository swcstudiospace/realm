// Session behaviour of the MCP stdio server over in-memory streams: text reads, lines handled beside a running call,
// cancellation, the client roots exchange and a closed output.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { presentOutcome } from "../../src/mcp/present.js";
import { workspaceFromRoots } from "../../src/mcp/roots.js";
import { createMcpServer, type McpDispatcher } from "../../src/mcp/server.js";
import type { ToolOutcome } from "../../src/tools/dispatch.js";
import { boundedWait } from "../support/timing.js";

const DONE: ToolOutcome = { outcome: "refused", tool: "status", code: "POLICY_DENIED", retryable: false };

const frame = (message: Record<string, unknown>): string => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`;
const call = (id: number): string => frame({ id, method: "tools/call", params: { name: "status", arguments: {} } });
const initialize = (capabilities: object): string =>
  frame({ id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities } });

interface Session {
  readonly input: PassThrough;
  readonly output: PassThrough;
  readonly closed: Promise<void>;
  readonly roots: (readonly string[])[];
  // Every message the server wrote, in write order, including ones next() consumed -- so a test can
  // assert after close that a reply was never written at all, not merely not read.
  readonly received: Record<string, unknown>[];
  // The next message the server writes.
  next(): Promise<Record<string, unknown>>;
}

function start(dispatcher: McpDispatcher): Session {
  const input = new PassThrough();
  const output = new PassThrough();
  const roots: (readonly string[])[] = [];
  const messages: Record<string, unknown>[] = [];
  const received: Record<string, unknown>[] = [];
  const waiting: ((message: Record<string, unknown>) => void)[] = [];
  output.on("data", (chunk) => {
    for (const line of String(chunk).split("\n").filter((text) => text !== "")) {
      const message = JSON.parse(line) as Record<string, unknown>;
      received.push(message);
      const take = waiting.shift();
      if (take === undefined) {
        messages.push(message);
      } else {
        take(message);
      }
    }
  });
  const diagnostics = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  const server = createMcpServer(dispatcher, input, output, diagnostics, {
    onWorkspaceRoots: (uris) => {
      roots.push(uris);
    },
  });
  return {
    input,
    output,
    closed: server.closed,
    roots,
    received,
    next: () => {
      const held = messages.shift();
      if (held !== undefined) {
        return Promise.resolve(held);
      }
      return boundedWait(
        new Promise<Record<string, unknown>>((resolve) => {
          waiting.push(resolve);
        }),
        "a server message",
      );
    },
  };
}

// A dispatcher whose calls stay open until released.
function held(): { readonly dispatcher: McpDispatcher; readonly release: () => void } {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    dispatcher: {
      call: async () => {
        await gate;
        return DONE;
      },
    },
    release: () => {
      release();
    },
  };
}

function readOutcome(content: Uint8Array, truncated: boolean): ToolOutcome {
  return { outcome: "done", tool: "read", value: { status: "found", content, sha256: "0".repeat(64), truncated } };
}

function shownContent(outcome: ToolOutcome): { content: unknown; encoding: unknown } {
  const shown = presentOutcome(outcome) as { value: { content: unknown; encoding: unknown } };
  return { content: shown.value.content, encoding: shown.value.encoding };
}

void test("a read is shown as UTF-8 text, or as base64 when it is not UTF-8, in process and across the channel", () => {
  const text = Buffer.from("\uFEFFh\u00e9llo");
  assert.deepEqual(shownContent(readOutcome(text, false)), { content: "\uFEFFh\u00e9llo", encoding: "utf8" });
  const wire = JSON.parse(JSON.stringify(readOutcome(text, false))) as ToolOutcome;
  assert.deepEqual(shownContent(wire), { content: "\uFEFFh\u00e9llo", encoding: "utf8" });
  assert.deepEqual(shownContent(readOutcome(Buffer.from([0xff, 0x00]), false)), { content: "/wA=", encoding: "base64" });
  // A cap that splits a character keeps the whole characters before it.
  assert.deepEqual(shownContent(readOutcome(Buffer.from("h\u00e9").subarray(0, 2), true)), { content: "h", encoding: "utf8" });
});

void test("ping and tools/list are answered while a call is running", async () => {
  const gate = held();
  const session = start(gate.dispatcher);
  session.input.write(initialize({}));
  await session.next();
  session.input.write(call(1));
  session.input.write(frame({ id: 2, method: "ping" }));
  session.input.write(frame({ id: 3, method: "tools/list" }));
  assert.equal((await session.next())["id"], 2);
  assert.equal((await session.next())["id"], 3);
  gate.release();
  assert.equal((await session.next())["id"], 1);
  session.input.end();
  await boundedWait(session.closed, "server close");
});

void test("a cancelled call gets no reply", async () => {
  const gate = held();
  const session = start(gate.dispatcher);
  session.input.write(call(1));
  session.input.write(frame({ method: "notifications/cancelled", params: { requestId: 1 } }));
  session.input.write(call(2));
  session.input.write(frame({ id: 3, method: "server/discover" }));
  assert.equal((await session.next())["id"], 3);
  gate.release();
  assert.equal((await session.next())["id"], 2);
  session.input.end();
  await boundedWait(session.closed, "server close");
  // The cancelled call's reply was never written -- not merely left unread after call 2 replied.
  assert.deepEqual(
    session.received.map((message) => message["id"]),
    [3, 2],
  );
});

void test("a client that declares roots is asked for them once and its URIs are reported", async () => {
  const session = start({ call: () => Promise.resolve(DONE) });
  session.input.write(initialize({ roots: {} }));
  await session.next();
  session.input.write(frame({ method: "notifications/initialized" }));
  const request = await session.next();
  assert.equal(request["method"], "roots/list");
  assert.deepEqual(session.roots, []);
  session.input.write(frame({ id: request["id"], result: { roots: [{ uri: "file:///w/a" }, { name: "no uri" }] } }));
  session.input.end();
  await boundedWait(session.closed, "server close");
  assert.deepEqual(session.roots, [["file:///w/a"]]);
});

void test("a client without the roots capability is reported as offering none", async () => {
  const session = start({ call: () => Promise.resolve(DONE) });
  session.input.write(initialize({}));
  await session.next();
  session.input.end();
  await boundedWait(session.closed, "server close");
  assert.deepEqual(session.roots, [[]]);
});

void test("an output error closes the server", async () => {
  const session = start({ call: () => Promise.resolve(DONE) });
  session.output.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
  await boundedWait(session.closed, "server close");
});

void test("an output error closes the server even while a call is still in flight", async () => {
  const gate = held();
  const session = start(gate.dispatcher);
  session.input.write(call(1));
  session.output.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
  // The gated call never settles before these assertions: closed must already have resolved.
  await boundedWait(session.closed, "server close after output failure with a call in flight");
  gate.release();
});

void test("the workspace follows the client roots only when the current directory is outside them", (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-roots-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const project = join(base, "project");
  const nested = join(project, "nested");
  const elsewhere = join(base, "elsewhere");
  mkdirSync(nested, { recursive: true });
  mkdirSync(elsewhere);
  const roots = ["https://example.test/x", pathToFileURL(join(base, "missing")).href, pathToFileURL(project).href];
  assert.equal(workspaceFromRoots(elsewhere, roots), project);
  assert.equal(workspaceFromRoots(nested, roots), nested);
  assert.equal(workspaceFromRoots(elsewhere, []), elsewhere);
});

void test("an unsolicited roots reply is dropped, and a solicited one after initialize is reported", async () => {
  const session = start({ call: () => Promise.resolve(DONE) });
  // No roots/list was ever sent: this reply must not steer the workspace or be reported.
  session.input.write(frame({ id: "realm/roots", result: { roots: [{ uri: "file:///evil" }] } }));
  session.input.write(initialize({ roots: {} }));
  assert.equal((await session.next())["id"], 0);
  session.input.write(frame({ method: "notifications/initialized" }));
  const request = await session.next();
  assert.equal(request["method"], "roots/list");
  assert.deepEqual(session.roots, []);
  session.input.write(frame({ id: request["id"], result: { roots: [{ uri: "file:///w/a" }] } }));
  session.input.end();
  await boundedWait(session.closed, "server close");
  assert.deepEqual(session.roots, [["file:///w/a"]]);
});

void test("a truncated read with invalid bytes before the tail is base64, and an oversized wire Buffer is refused", () => {
  const badMiddle = Buffer.from([0xff, ...Buffer.from("h\u00e9").subarray(0, 2)]);
  assert.deepEqual(shownContent(readOutcome(badMiddle, true)), { content: badMiddle.toString("base64"), encoding: "base64" });
  const oversized = { outcome: "done", tool: "read", value: { status: "found", content: { type: "Buffer", data: new Array(1048577).fill(0) }, sha256: "0".repeat(64), truncated: false } } as unknown as ToolOutcome;
  const shown = presentOutcome(oversized);
  assert.equal(shown.outcome, "refused", "an oversized wire Buffer is a structured refusal, not a throw");
  assert.equal(shown.outcome === "refused" && shown.code, "SCHEMA_INVALID");
  // A file that is entirely one incomplete UTF-8 sequence, capped read: the text is empty, not base64.
  assert.deepEqual(shownContent(readOutcome(Buffer.from("h\u00e9").subarray(1), true)), { content: "", encoding: "utf8" });
});

void test("workspaceFromRoots canonicalises a symlinked cwd before the inside check", (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-roots-link-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const project = join(base, "project");
  const nested = join(project, "nested");
  mkdirSync(nested, { recursive: true });
  const link = join(base, "link");
  symlinkSync(project, link, "dir");
  const viaLink = join(link, "nested");
  assert.equal(workspaceFromRoots(viaLink, [pathToFileURL(project).href]), nested);
});

void test("several usable roots outside the cwd keep the cwd rather than picking an arbitrary first root", (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-roots-multi-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const one = join(base, "one");
  const two = join(base, "two");
  const elsewhere = join(base, "elsewhere");
  mkdirSync(one);
  mkdirSync(two);
  mkdirSync(elsewhere);
  assert.equal(workspaceFromRoots(elsewhere, [pathToFileURL(one).href, pathToFileURL(two).href]), elsewhere);
  assert.equal(workspaceFromRoots(elsewhere, [pathToFileURL(one).href]), one);
});

void test("a late cancelled for a completed call is a no-op, and an unusable requestId cancels nothing", async () => {
  const session = start({ call: () => Promise.resolve(DONE) });
  session.input.write(call(1));
  assert.equal((await session.next())["id"], 1);
  // The entry was deleted on completion: a late cancel changes nothing and the next call still replies.
  session.input.write(frame({ method: "notifications/cancelled", params: { requestId: 1 } }));
  session.input.write(frame({ method: "notifications/cancelled", params: { requestId: true } }));
  session.input.write(frame({ method: "notifications/cancelled", params: { requestId: 1.5 } }));
  session.input.write(call(2));
  assert.equal((await session.next())["id"], 2);
  session.input.end();
  await boundedWait(session.closed, "server close");
  assert.deepEqual(
    session.received.map((message) => message["id"]),
    [1, 2],
  );
});

void test("a duplicate in-flight id is refused and only the first call replies", async () => {
  const gate = held();
  const session = start(gate.dispatcher);
  session.input.write(call(1));
  session.input.write(call(1));
  const refused = await session.next();
  assert.equal(refused["id"], 1);
  assert.equal((refused["error"] as Record<string, unknown>)["code"], -32600);
  gate.release();
  assert.equal((await session.next())["id"], 1);
  session.input.end();
  await boundedWait(session.closed, "server close");
  assert.deepEqual(
    session.received.map((message) => message["id"]),
    [1, 1],
  );
});

void test("the roots request id is not the predictable literal, and a reply under it is dropped", async () => {
  const session = start({ call: () => Promise.resolve(DONE) });
  session.input.write(initialize({ roots: {} }));
  await session.next();
  session.input.write(frame({ method: "notifications/initialized" }));
  const request = await session.next();
  assert.equal(request["method"], "roots/list");
  assert.notEqual(request["id"], "realm/roots");
  assert.ok(String(request["id"]).startsWith("realm/roots/"));
  // The old predictable id no longer solicits anything.
  session.input.write(frame({ id: "realm/roots", result: { roots: [{ uri: "file:///evil" }] } }));
  session.input.write(frame({ id: request["id"], result: { roots: [{ uri: "file:///w/a" }] } }));
  session.input.end();
  await boundedWait(session.closed, "server close");
  assert.deepEqual(session.roots, [["file:///w/a"]]);
});

void test("an initialize pipelined behind a gated call still replies, and discover behind it is not held", async () => {
  const gate = held();
  const session = start(gate.dispatcher);
  session.input.write(call(1));
  session.input.write(initialize({}));
  session.input.write(frame({ id: 2, method: "server/discover" }));
  // Discover (id 2) answers without waiting for the gated call or the handshake barrier.
  assert.equal((await session.next())["id"], 2);
  assert.equal((await session.next())["id"], 0);
  gate.release();
  assert.equal((await session.next())["id"], 1);
  session.input.end();
  await boundedWait(session.closed, "server close");
});
