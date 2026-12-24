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
  // The next message the server writes.
  next(): Promise<Record<string, unknown>>;
}

function start(dispatcher: McpDispatcher): Session {
  const input = new PassThrough();
  const output = new PassThrough();
  const roots: (readonly string[])[] = [];
  const messages: Record<string, unknown>[] = [];
  const waiting: ((message: Record<string, unknown>) => void)[] = [];
  output.on("data", (chunk) => {
    for (const line of String(chunk).split("\n").filter((text) => text !== "")) {
      const message = JSON.parse(line) as Record<string, unknown>;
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

function shownContent(outcome: ToolOutcome): { content: unknown; text: unknown; encoding: unknown } {
  const shown = presentOutcome(outcome) as { value: { content: unknown; text: unknown; encoding: unknown } };
  const bytes = shown.value.content instanceof Uint8Array ? Array.from(shown.value.content) : shown.value.content;
  return { content: bytes, text: shown.value.text, encoding: shown.value.encoding };
}

void test("a read keeps its frozen byte content and gains additive text, in process and across the channel", () => {
  const bytes = Array.from(Buffer.from("\uFEFFh\u00e9llo"));
  const text = Buffer.from("\uFEFFh\u00e9llo");
  // BOM is consumed by the decoder: text carries no stray U+FEFF, while content bytes are untouched.
  assert.deepEqual(shownContent(readOutcome(text, false)), { content: bytes, text: "h\u00e9llo", encoding: "utf8" });
  const wire = JSON.parse(JSON.stringify(readOutcome(text, false))) as ToolOutcome;
  assert.deepEqual(shownContent(wire), { content: { type: "Buffer", data: bytes }, text: "h\u00e9llo", encoding: "utf8" });
  assert.deepEqual(shownContent(readOutcome(Buffer.from([0xff, 0x00]), false)), { content: [0xff, 0x00], text: "/wA=", encoding: "base64" });
  // A cap that splits a character keeps the whole characters before it, truncated or not.
  assert.deepEqual(shownContent(readOutcome(Buffer.from("h\u00e9").subarray(0, 2), true)), { content: [104, 0xc3], text: "h", encoding: "utf8" });
  assert.deepEqual(shownContent(readOutcome(Buffer.from("h\u00e9").subarray(0, 2), false)), { content: [104, 0xc3], text: "h", encoding: "utf8" });
});

void test("requests are handled in arrival order: ping and tools/list wait behind a running call", async () => {
  const gate = held();
  const session = start(gate.dispatcher);
  session.input.write(initialize({}));
  await session.next();
  session.input.write(call(1));
  session.input.write(frame({ id: 2, method: "ping" }));
  session.input.write(frame({ id: 3, method: "tools/list" }));
  gate.release();
  assert.equal((await session.next())["id"], 1);
  assert.equal((await session.next())["id"], 2);
  assert.equal((await session.next())["id"], 3);
  session.input.end();
  await boundedWait(session.closed, "server close");
});

void test("a cancellation notification after a call does not suppress its reply (sequential handling)", async () => {
  const gate = held();
  const session = start(gate.dispatcher);
  session.input.write(call(1));
  session.input.write(frame({ method: "notifications/cancelled", params: { requestId: 1 } }));
  session.input.write(call(2));
  session.input.write(frame({ id: 3, method: "server/discover" }));
  gate.release();
  assert.equal((await session.next())["id"], 1);
  assert.equal((await session.next())["id"], 2);
  assert.equal((await session.next())["id"], 3);
  session.input.end();
  await boundedWait(session.closed, "server close");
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

void test("an unsolicited roots reply before roots/list is sent does not steer the workspace", async () => {
  const session = start({ call: () => Promise.resolve(DONE) });
  session.input.write(frame({ id: "realm/roots", result: { roots: [{ uri: "file:///spoofed" }] } }));
  session.input.write(initialize({ roots: {} }));
  await session.next();
  assert.deepEqual(session.roots, []);
  session.input.write(frame({ method: "notifications/initialized" }));
  const request = await session.next();
  assert.equal(request["method"], "roots/list");
  session.input.write(frame({ id: request["id"], result: { roots: [{ uri: "file:///w/real" }] } }));
  session.input.end();
  await boundedWait(session.closed, "server close");
  assert.deepEqual(session.roots, [["file:///w/real"]]);
});

void test("a ping-only client is reported as offering no roots", async () => {
  const session = start({ call: () => Promise.resolve(DONE) });
  session.input.write(frame({ id: 9, method: "ping" }));
  await session.next();
  assert.deepEqual(session.roots, [[]]);
  session.input.end();
  await boundedWait(session.closed, "server close");
  assert.deepEqual(session.roots, [[]]);
});

void test("a notification-only client is reported as offering no roots", async () => {
  const session = start({ call: () => Promise.resolve(DONE) });
  session.input.write(frame({ method: "notifications/cancelled", params: { requestId: 1 } }));
  for (let index = 0; index < 10; index += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  assert.deepEqual(session.roots, [[]]);
  session.input.end();
  await boundedWait(session.closed, "server close");
  assert.deepEqual(session.roots, [[]]);
});

void test("a failed initialize handshake is reported as offering no roots", async () => {
  const session = start({ call: () => Promise.resolve(DONE) });
  session.input.write(frame({ id: 0, method: "initialize", params: {} }));
  await session.next();
  assert.deepEqual(session.roots, [[]]);
  session.input.end();
  await boundedWait(session.closed, "server close");
  assert.deepEqual(session.roots, [[]]);
});

void test("a transient output error does not close the server or discard buffered lines", async () => {
  const session = start({ call: () => Promise.resolve(DONE) });
  session.output.emit("error", Object.assign(new Error("write EAGAIN"), { code: "EAGAIN" }));
  session.input.write(frame({ id: 9, method: "server/discover" }));
  assert.equal((await session.next())["id"], 9);
  session.input.end();
  await boundedWait(session.closed, "server close");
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
  assert.equal(workspaceFromRoots(elsewhere, [pathToFileURL("/etc").href]), elsewhere, "an unrelated system directory cannot steer the workspace");
  const link = join(base, "link-to-project");
  symlinkSync(project, link);
  const throughLink = join(link, "nested");
  assert.equal(workspaceFromRoots(throughLink, [pathToFileURL(project).href]), throughLink, "a symlinked cwd inside a root is kept");
});
