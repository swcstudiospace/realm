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

void test("V15-KNOW: resolveSubstrateConfig requires a loopback http(s) URL, a token, and the bearer acknowledgement, and trims both", () => {
  assert.equal(resolveSubstrateConfig({}), undefined);
  assert.equal(resolveSubstrateConfig({ REALM_SUBSTRATE_MCP_URL: "  " }), undefined);
  assert.equal(resolveSubstrateConfig({ REALM_SUBSTRATE_MCP_URL: "not a url" }), undefined);
  assert.equal(
    resolveSubstrateConfig({ REALM_SUBSTRATE_MCP_URL: "http://127.0.0.1:7410/mcp", REALM_SUBSTRATE_TOKEN: TOKEN }),
    undefined,
    "without the explicit bearer acknowledgement the endpoint is not configured, so the token is never sent",
  );
  assert.equal(
    resolveSubstrateConfig({
      REALM_SUBSTRATE_MCP_URL: "http://127.0.0.1:7410/mcp",
      REALM_SUBSTRATE_TOKEN: TOKEN,
      REALM_SUBSTRATE_ALLOW_LOOPBACK_BEARER: "0",
    }),
    undefined,
    'only REALM_SUBSTRATE_ALLOW_LOOPBACK_BEARER exactly "1" enables resolution',
  );
  assert.equal(
    resolveSubstrateConfig({
      REALM_SUBSTRATE_MCP_URL: "http://example.com:7410/mcp",
      REALM_SUBSTRATE_TOKEN: TOKEN,
      REALM_SUBSTRATE_ALLOW_LOOPBACK_BEARER: "1",
    }),
    undefined,
    "a non-loopback endpoint is not configured, so the token is never sent off-host",
  );
  assert.equal(
    resolveSubstrateConfig({
      REALM_SUBSTRATE_MCP_URL: "ftp://127.0.0.1:7410/mcp",
      REALM_SUBSTRATE_TOKEN: TOKEN,
      REALM_SUBSTRATE_ALLOW_LOOPBACK_BEARER: "1",
    }),
    undefined,
    "a non-http(s) endpoint is not configured",
  );
  assert.equal(
    resolveSubstrateConfig({
      REALM_SUBSTRATE_MCP_URL: "http://user:pass@127.0.0.1:7410/mcp",
      REALM_SUBSTRATE_TOKEN: TOKEN,
      REALM_SUBSTRATE_ALLOW_LOOPBACK_BEARER: "1",
    }),
    undefined,
    "an endpoint carrying URL userinfo is not configured",
  );
  assert.equal(
    resolveSubstrateConfig({
      REALM_SUBSTRATE_MCP_URL: "http://:pass@127.0.0.1:7410/mcp",
      REALM_SUBSTRATE_TOKEN: TOKEN,
      REALM_SUBSTRATE_ALLOW_LOOPBACK_BEARER: "1",
    }),
    undefined,
    "a password-only userinfo endpoint is likewise not configured",
  );
  assert.equal(
    resolveSubstrateConfig({ REALM_SUBSTRATE_MCP_URL: "http://127.0.0.1:7410/mcp", REALM_SUBSTRATE_ALLOW_LOOPBACK_BEARER: "1" }),
    undefined,
    "a tokenless endpoint is not configured: substrate always requires the bearer",
  );
  assert.equal(
    resolveSubstrateConfig({
      REALM_SUBSTRATE_MCP_URL: "http://127.0.0.1:7410/mcp",
      REALM_SUBSTRATE_TOKEN: "  ",
      REALM_SUBSTRATE_ALLOW_LOOPBACK_BEARER: "1",
    }),
    undefined,
    "a blank token is no token, so the endpoint is not configured",
  );
  assert.deepEqual(
    resolveSubstrateConfig({
      REALM_SUBSTRATE_MCP_URL: " http://127.0.0.1:7410/mcp ",
      REALM_SUBSTRATE_TOKEN: ` ${TOKEN} `,
      REALM_SUBSTRATE_ALLOW_LOOPBACK_BEARER: "1",
    }),
    { url: "http://127.0.0.1:7410/mcp", token: TOKEN },
  );
  assert.deepEqual(
    resolveSubstrateConfig({
      REALM_SUBSTRATE_MCP_URL: "http://localhost:7410/mcp",
      REALM_SUBSTRATE_TOKEN: TOKEN,
      REALM_SUBSTRATE_ALLOW_LOOPBACK_BEARER: "1",
    }),
    { url: "http://localhost:7410/mcp", token: TOKEN },
  );
  assert.deepEqual(
    resolveSubstrateConfig({
      REALM_SUBSTRATE_MCP_URL: "https://[::1]:7410/mcp",
      REALM_SUBSTRATE_TOKEN: TOKEN,
      REALM_SUBSTRATE_ALLOW_LOOPBACK_BEARER: "1",
    }),
    { url: "https://[::1]:7410/mcp", token: TOKEN },
    "an https loopback endpoint resolves like an http one",
  );
});

void test("CDP-158-05: tool receipts are off unless REALM_SUBSTRATE_RECEIPTS is exactly 1", () => {
  const env = { REALM_SUBSTRATE_MCP_URL: "http://127.0.0.1:7410/mcp", REALM_SUBSTRATE_TOKEN: TOKEN, REALM_SUBSTRATE_ALLOW_LOOPBACK_BEARER: "1" };
  assert.equal(resolveSubstrateConfig({ ...env, REALM_SUBSTRATE_RECEIPTS: "0" })?.receipts, undefined);
  assert.equal(resolveSubstrateConfig({ ...env, REALM_SUBSTRATE_RECEIPTS: "1" })?.receipts, true);
  assert.deepEqual(resolveSubstrateConfig({ ...env, REALM_SUBSTRATE_RECEIPTS: "1", REALM_SUBSTRATE_DATAPLANE: "1" }), {
    url: env.REALM_SUBSTRATE_MCP_URL,
    token: TOKEN,
    receipts: true,
    dataplane: true,
  });
});

void test("V15-KNOW: an unconfigured bridge refuses POLICY_DENIED before any request", async () => {
  await expectRefusal(searchSubstrateLessons(undefined, "lock race"), "POLICY_DENIED");
  await expectRefusal(searchSubstrateLessons({ url: "" }, "lock race"), "POLICY_DENIED");
  await expectRefusal(searchSubstrateLessons({ url: "  " }, "lock race"), "POLICY_DENIED");
});

void test("V15-KNOW: an empty query refuses SCHEMA_INVALID before any request", async () => {
  await expectRefusal(searchSubstrateLessons({ url: "http://127.0.0.1:7410/mcp", token: TOKEN }, "  "), "SCHEMA_INVALID");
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

// Answers initialize normally, then hands the tools/call to the given responder.
function withInit(tool: Handler): Handler {
  return (request, response) => {
    if (request.body["method"] === "initialize") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(jsonRpcResult(request.body["id"], { protocolVersion: "2025-03-26", capabilities: {} }));
      return;
    }
    tool(request, response);
  };
}

void test("V15-KNOW: an empty substrate entry list is an empty hit list, not a refusal", async (t) => {
  const fake = await startFake(t, happyHandler({ entries: [] }));
  assert.deepEqual(await searchSubstrateLessons(configOf(fake), "nothing stored"), { hits: [] });
});

void test("V15-KNOW: a search without a token sends no Authorization header", async (t) => {
  const fake = await startFake(t, happyHandler({ entries: [{ id: "e1", subject: "open", text: "served anyway" }] }));
  const value = await searchSubstrateLessons({ url: fake.url }, "open");
  assert.deepEqual(value.hits, [{ name: "open", excerpt: "served anyway" }]);
  for (const request of fake.seen) {
    assert.equal(request.authorization, undefined);
  }
});

void test("V15-KNOW: bare-array and structuredContent payloads map to hits, skipping non-text blocks", async (t) => {
  const bare = await startFake(t, happyHandler([{ id: "a1", subject: "bare", text: "array payload body" }]));
  assert.deepEqual((await searchSubstrateLessons(configOf(bare), "array")).hits, [
    { name: "bare", excerpt: "array payload body" },
  ]);
  const structured = await startFake(
    t,
    withInit((request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        jsonRpcResult(request.body["id"], {
          content: [{ type: "image", data: "ignored" }],
          structuredContent: { entries: [{ id: "s1", subject: "structured", text: "structured body" }] },
        }),
      );
    }),
  );
  assert.deepEqual((await searchSubstrateLessons(configOf(structured), "structured")).hits, [
    { name: "structured", excerpt: "structured body" },
  ]);
});

void test("V15-KNOW: entry name and text fall back through their key lists and unusable entries are skipped", async (t) => {
  const fake = await startFake(
    t,
    happyHandler({
      entries: [
        "not an entry record",
        { subject: 42, id: "by-id", excerpt: "excerpt key body" },
        { subject: "", title: "by-title", body: "body key text" },
        { id: "blank", text: "   " },
        { text: "no name body" },
        { subject: "s".repeat(300), text: "long subject body" },
      ],
    }),
  );
  const value = await searchSubstrateLessons(configOf(fake), "body");
  assert.deepEqual(value.hits.slice(0, 3), [
    { name: "by-id", excerpt: "excerpt key body" },
    { name: "by-title", excerpt: "body key text" },
    { name: "substrate", excerpt: "no name body" },
  ]);
  assert.equal(value.hits.length, 4, "the non-record and blank-text entries are skipped, never invented");
  assert.equal(value.hits[3]?.name.length, 256, "hit names are capped at 256 characters");
});

void test("V15-KNOW: tool-error, non-JSON text and entry-less payloads refuse MCP_INPUT_FAILED", async (t) => {
  const toolError = await startFake(
    t,
    withInit((request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(jsonRpcResult(request.body["id"], { isError: true, content: [{ type: "text", text: "failed" }] }));
    }),
  );
  await expectRefusal(searchSubstrateLessons(configOf(toolError), "x"), "REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
  const nonJsonText = await startFake(
    t,
    withInit((request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(jsonRpcResult(request.body["id"], { content: [{ type: "text", text: "not json at all" }] }));
    }),
  );
  await expectRefusal(searchSubstrateLessons(configOf(nonJsonText), "x"), "REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
  const entryLess = await startFake(t, happyHandler({ unrelated: true }));
  await expectRefusal(searchSubstrateLessons(configOf(entryLess), "x"), "REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
  const scalarResult = await startFake(
    t,
    withInit((request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(jsonRpcResult(request.body["id"], "a plain string result"));
    }),
  );
  await expectRefusal(searchSubstrateLessons(configOf(scalarResult), "x"), "REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
});

void test("V15-KNOW: a JSON-RPC error reply refuses MCP_INPUT_FAILED without surfacing its message", async (t) => {
  const fake = await startFake(
    t,
    withInit((request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ jsonrpc: "2.0", id: request.body["id"], error: { code: -32603, message: "boom-internal-detail" } }),
      );
    }),
  );
  const error = await expectRefusal(searchSubstrateLessons(configOf(fake), "x"), "REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
  assert.equal(error.message.includes("boom-internal-detail"), false, "substrate error text never enters a refusal");
  assert.equal(fake.seen.length, 2);
});

void test("V15-KNOW: an initialize error refuses before any tools/call is sent", async (t) => {
  const fake = await startFake(t, (request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: request.body["id"], error: { code: -32600 } }));
  });
  await expectRefusal(searchSubstrateLessons(configOf(fake), "x"), "REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
  assert.equal(fake.seen.length, 1, "the exchange stops at the refused initialize");
});

void test("V15-KNOW: malformed, scalar, result-less and empty replies refuse MCP_INPUT_FAILED", async (t) => {
  for (const body of ["this is not json", "42", "", JSON.stringify({ jsonrpc: "2.0", id: 1 })]) {
    const fake = await startFake(t, (_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(body);
    });
    await expectRefusal(searchSubstrateLessons(configOf(fake), "x"), "REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
  }
  const noContent = await startFake(t, (_request, response) => {
    response.writeHead(204);
    response.end();
  });
  await expectRefusal(searchSubstrateLessons(configOf(noContent), "x"), "REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
});

void test("V15-KNOW: a 403 refuses like a 401 and another non-2xx refuses MCP_INPUT_FAILED", async (t) => {
  const forbidden = await startFake(t, (_request, response) => {
    response.writeHead(403, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "forbidden" }));
  });
  await expectRefusal(searchSubstrateLessons(configOf(forbidden), "x"), "REALM_NOT_ACTIVE", "POLICY_DENIED");
  const broken = await startFake(t, (_request, response) => {
    response.writeHead(500, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "internal" }));
  });
  await expectRefusal(searchSubstrateLessons(configOf(broken), "x"), "REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
});

void test("V15-KNOW: a redirect is never followed, so the bearer is never re-sent to its target", async (t) => {
  const fake = await startFake(t, (_request, response) => {
    response.writeHead(302, { location: "http://127.0.0.1:1/elsewhere" });
    response.end();
  });
  await expectRefusal(searchSubstrateLessons(configOf(fake), "x"), "REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
  assert.equal(fake.seen.length, 1, "exactly the one refused POST was sent");
});

void test("V15-KNOW: a declared oversize length refuses before the body is read", async (t) => {
  const fake = await startFake(t, (_request, response) => {
    response.writeHead(200, { "content-type": "application/json", "content-length": String(300 * 1024) });
    response.write("{}");
    // The body is deliberately never completed: the client must refuse on the declared length alone.
  });
  await expectRefusal(searchSubstrateLessons(configOf(fake), "x"), "REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
});

void test("V15-KNOW: a chunked reply that grows past the cap refuses MCP_INPUT_FAILED", async (t) => {
  const fake = await startFake(
    t,
    withInit((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      for (let index = 0; index < 5; index += 1) {
        response.write("y".repeat(64 * 1024));
      }
      response.end();
    }),
  );
  await expectRefusal(searchSubstrateLessons(configOf(fake), "x"), "REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
});

void test("V15-KNOW: SSE priming frames are skipped and the last JSON data frame is the reply", async (t) => {
  const fake = await startFake(t, (request, response) => {
    const stale =
      request.body["method"] === "initialize"
        ? { protocolVersion: "1900-01-01", capabilities: {} }
        : toolText({ entries: [{ id: "stale", subject: "stale", text: "stale body" }] });
    const fresh =
      request.body["method"] === "initialize"
        ? { protocolVersion: "2025-03-26", capabilities: {} }
        : toolText({ entries: [{ id: "fresh", subject: "fresh", text: "fresh body" }] });
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      `data: priming-not-json\r\n\r\ndata:\r\n\r\ndata: ${jsonRpcResult(request.body["id"], stale)}\r\n\r\ndata: ${jsonRpcResult(request.body["id"], fresh)}\r\n\r\ndata: [DONE]\r\n`,
    );
  });
  assert.deepEqual((await searchSubstrateLessons(configOf(fake), "fresh")).hits, [{ name: "fresh", excerpt: "fresh body" }]);
});

void test("V15-KNOW: an SSE-shaped body under a JSON content type is still parsed as frames", async (t) => {
  const fake = await startFake(t, (request, response) => {
    const result =
      request.body["method"] === "initialize"
        ? { protocolVersion: "2025-03-26", capabilities: {} }
        : toolText({ entries: [{ id: "e1", subject: "framed", text: "framed body" }] });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(`data: ${jsonRpcResult(request.body["id"], result)}\n\n`);
  });
  assert.deepEqual((await searchSubstrateLessons(configOf(fake), "framed")).hits, [{ name: "framed", excerpt: "framed body" }]);
});

void test("V15-KNOW: an SSE stream with no JSON data frame refuses MCP_INPUT_FAILED", async (t) => {
  const fake = await startFake(t, (_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end("event: message\ndata: still-not-json\n\ndata: [DONE]\n");
  });
  await expectRefusal(searchSubstrateLessons(configOf(fake), "x"), "REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
});
