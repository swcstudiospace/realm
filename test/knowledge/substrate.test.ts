import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { RealmError } from "../../src/core/errors.js";
import {
  resolveSubstrateConfig,
  searchSubstrateLessons,
  type SubstrateConfig,
} from "../../src/knowledge/substrate.js";
import { makeHarness } from "../support/fake-tools.js";

// Phase 97 (V15-KNOW): the substrate bridge against a fake substrate MCP server on a
// loopback ephemeral port. The fake speaks the verified contract (stateless POSTs:
// initialize, then tools/call memory_search{query, limit}, bearer-gated) and records
// every request, so the tests pin the wire shape the client sends, the hit mapping it
// returns, and the catalogue refusal each failure mode becomes. No test reaches a real
// substrate, and the sentinel token must appear in no error and no audit line.

const TOKEN = "substrate-test-token-must-not-leak";

interface SeenRequest {
  readonly method: string | undefined;
  readonly authorization: string | undefined;
  readonly accept: string | undefined;
  readonly body: Record<string, unknown>;
}

type Handler = (request: SeenRequest, response: ServerResponse) => void;

interface FakeSubstrate {
  readonly url: string;
  readonly port: number;
  readonly seen: SeenRequest[];
}

function jsonRpcResult(id: unknown, result: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}

function toolText(payload: unknown): unknown {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function entries(count: number): Record<string, unknown>[] {
  return Array.from({ length: count }, (_unused, index) => ({
    id: `entry-${String(index)}`,
    subject: `lesson-${String(index)}`,
    text: `body of lesson ${String(index)}`,
  }));
}

// The well-behaved substrate: initialize answers a server info result, tools/call
// answers the given memory_search payload as one JSON document.
function happyHandler(payload: unknown): Handler {
  return (request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    if (request.body["method"] === "initialize") {
      response.end(jsonRpcResult(request.body["id"], { protocolVersion: "2025-03-26", capabilities: {} }));
      return;
    }
    response.end(jsonRpcResult(request.body["id"], toolText(payload)));
  };
}

async function startFake(t: TestContext, handler: Handler): Promise<FakeSubstrate> {
  const seen: SeenRequest[] = [];
  const server = createServer((incoming: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    incoming.on("end", () => {
      const request: SeenRequest = {
        method: incoming.method,
        authorization: incoming.headers.authorization,
        accept: incoming.headers.accept,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
      };
      seen.push(request);
      handler(request, response);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  });
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${String(port)}/mcp`, port, seen };
}

function configOf(fake: FakeSubstrate, extra: Partial<SubstrateConfig> = {}): SubstrateConfig {
  return { url: fake.url, token: TOKEN, ...extra };
}

async function expectRefusal(promise: Promise<unknown>, code: string, causeCode?: string): Promise<RealmError> {
  try {
    await promise;
  } catch (error: unknown) {
    assert.ok(error instanceof RealmError, `expected a RealmError, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.equal(error.causeCode, causeCode);
    assert.equal(error.message.includes(TOKEN), false, "the token must never enter an error");
    return error;
  }
  assert.fail(`expected a ${code} refusal`);
}

void test("V15-KNOW: resolveSubstrateConfig requires a loopback http(s) URL and trims the token", () => {
  assert.equal(resolveSubstrateConfig({}), undefined);
  assert.equal(resolveSubstrateConfig({ REALM_SUBSTRATE_MCP_URL: "  " }), undefined);
  assert.equal(resolveSubstrateConfig({ REALM_SUBSTRATE_MCP_URL: "not a url" }), undefined);
  assert.equal(
    resolveSubstrateConfig({ REALM_SUBSTRATE_MCP_URL: "http://example.com:7410/mcp", REALM_SUBSTRATE_TOKEN: TOKEN }),
    undefined,
    "a non-loopback endpoint is not configured, so the token is never sent off-host",
  );
  assert.deepEqual(
    resolveSubstrateConfig({ REALM_SUBSTRATE_MCP_URL: "http://127.0.0.1:7410/mcp", REALM_SUBSTRATE_TOKEN: ` ${TOKEN} ` }),
    { url: "http://127.0.0.1:7410/mcp", token: TOKEN },
  );
  assert.deepEqual(resolveSubstrateConfig({ REALM_SUBSTRATE_MCP_URL: "http://localhost:7410/mcp" }), {
    url: "http://localhost:7410/mcp",
  });
});

void test("V15-KNOW: an unconfigured bridge refuses POLICY_DENIED before any request", async () => {
  await expectRefusal(searchSubstrateLessons(undefined, "lock race"), "POLICY_DENIED");
  await expectRefusal(searchSubstrateLessons({ url: "" }, "lock race"), "POLICY_DENIED");
});

void test("V15-KNOW: a search POSTs initialize then tools/call memory_search and maps entries to hits", async (t) => {
  const fake = await startFake(
    t,
    happyHandler({
      entries: [
        { id: "e1", subject: "lock-race", text: "Hold   the mutex\nacross the check." },
        { id: "e2", text: "x".repeat(300) },
        { id: "e3", subject: "no-text" },
        ...entries(30),
      ],
    }),
  );
  const value = await searchSubstrateLessons(configOf(fake), "lock race");
  assert.deepEqual(
    fake.seen.map((request) => request.body["method"]),
    ["initialize", "tools/call"],
  );
  for (const request of fake.seen) {
    assert.equal(request.method, "POST");
    assert.equal(request.authorization, `Bearer ${TOKEN}`);
    assert.match(request.accept ?? "", /text\/event-stream/);
  }
  assert.deepEqual(fake.seen[1]?.body["params"], {
    name: "memory_search",
    arguments: { query: "lock race", limit: 20 },
  });
  assert.equal(value.hits.length, 20, "hits are capped at 20, and the textless entry is skipped");
  assert.deepEqual(value.hits[0], { name: "lock-race", excerpt: "Hold the mutex across the check." });
  assert.equal(value.hits[1]?.name, "e2", "an entry without a subject is named by its id");
  assert.equal(value.hits[1].excerpt.length, 200, "excerpts are capped at 200 characters");
});

void test("V15-KNOW: an SSE reply's data frames are parsed to the same hits", async (t) => {
  const fake = await startFake(t, (request, response) => {
    const result =
      request.body["method"] === "initialize"
        ? { protocolVersion: "2025-03-26", capabilities: {} }
        : toolText({ entries: [{ id: "e1", subject: "sse-lesson", text: "streamed body" }] });
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`event: message\ndata: ${jsonRpcResult(request.body["id"], result)}\n\n`);
  });
  const value = await searchSubstrateLessons(configOf(fake), "streamed");
  assert.deepEqual(value.hits, [{ name: "sse-lesson", excerpt: "streamed body" }]);
});

void test("V15-KNOW: a 401 refuses REALM_NOT_ACTIVE with cause POLICY_DENIED", async (t) => {
  const fake = await startFake(t, (_request, response) => {
    response.writeHead(401, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "unauthorized" }));
  });
  await expectRefusal(searchSubstrateLessons(configOf(fake), "anything"), "REALM_NOT_ACTIVE", "POLICY_DENIED");
});

void test("V15-KNOW: a substrate that never replies refuses REALM_NOT_ACTIVE with cause TOOL_TIMEOUT", async (t) => {
  const fake = await startFake(t, () => {
    // No reply at all: the client's own bound must settle the exchange.
  });
  await expectRefusal(
    searchSubstrateLessons(configOf(fake, { timeoutMs: 50 }), "anything"),
    "REALM_NOT_ACTIVE",
    "TOOL_TIMEOUT",
  );
});

void test("V15-KNOW: an oversize reply refuses REALM_NOT_ACTIVE with cause MCP_INPUT_FAILED", async (t) => {
  const fake = await startFake(t, (request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    if (request.body["method"] === "initialize") {
      response.end(jsonRpcResult(request.body["id"], { protocolVersion: "2025-03-26", capabilities: {} }));
      return;
    }
    const giant = { entries: [{ id: "e1", subject: "giant", text: "y".repeat(300 * 1024) }] };
    response.end(jsonRpcResult(request.body["id"], toolText(giant)));
  });
  await expectRefusal(searchSubstrateLessons(configOf(fake), "giant"), "REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
});

void test("V15-KNOW: a down substrate refuses REALM_NOT_ACTIVE with cause MCP_INPUT_FAILED", async () => {
  // A port nothing listens on: bind a throwaway server, take its port, close it.
  const throwaway = createServer();
  await new Promise<void>((resolve) => {
    throwaway.listen(0, "127.0.0.1", resolve);
  });
  const deadPort = (throwaway.address() as AddressInfo).port;
  await new Promise<void>((resolve) => {
    throwaway.close(() => {
      resolve();
    });
  });
  await expectRefusal(
    searchSubstrateLessons({ url: `http://127.0.0.1:${String(deadPort)}/mcp`, token: TOKEN, timeoutMs: 2_000 }, "anything"),
    "REALM_NOT_ACTIVE",
    "MCP_INPUT_FAILED",
  );
});

void test("V15-KNOW: lessons_search source substrate runs end to end and the token reaches no audit line", async (t) => {
  const fake = await startFake(t, happyHandler({ entries: [{ id: "e1", subject: "from-substrate", text: "remote lesson body" }] }));
  const h = makeHarness(t, { substrate: configOf(fake) });
  const outcome = await h.dispatcher.call({ lessons_search: { query: "remote", source: "substrate" } });
  assert.equal(outcome.outcome, "done");
  assert.equal(outcome.tool, "lessons_search");
  assert.deepEqual(outcome.value.hits, [{ name: "from-substrate", excerpt: "remote lesson body" }]);
  assert.deepEqual(h.phases(), ["admission", "result"]);
  assert.equal(h.auditText().includes(TOKEN), false, "the token must never enter an audit line");
});

void test("V15-KNOW: lessons_search source substrate with no bridge configured refuses POLICY_DENIED", async (t) => {
  const h = makeHarness(t);
  const outcome = await h.dispatcher.call({ lessons_search: { query: "remote", source: "substrate" } });
  assert.equal(outcome.outcome, "refused");
  assert.equal(outcome.tool, "lessons_search");
  assert.equal(outcome.code, "POLICY_DENIED");

});
