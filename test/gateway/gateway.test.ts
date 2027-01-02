import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditFileOf } from "../../src/audit/fence.js";
import { appendAudit, type AuditEntryInput } from "../../src/audit/log.js";
import { verifyBindingReceipt, type BindingReceipt } from "../../src/core/binding-receipt.js";
import { RealmError } from "../../src/core/errors.js";
import { loadGatewayConfig } from "../../src/gateway/config.js";
import { createGatewayServer } from "../../src/gateway/server.js";
import { MCP_MODERN_VERSION, META_PROTOCOL_VERSION } from "../../src/mcp/protocol.js";
import { MCP_TOOL_DESCRIPTORS } from "../../src/mcp/server.js";
import { sessionIdOfWorkspace } from "../../src/session/paths.js";
import type { ToolOutcome } from "../../src/tools/dispatch.js";
import { TEST_AUTHORITY, TEST_AUTHORITY_SOURCE } from "../support/receipt-keys.js";
import { LOOPBACK_CERT_PEM, LOOPBACK_KEY_PEM } from "./loopback-tls.js";

const WS_A = "/srv/projects/alpha";
const WS_B = "/srv/projects/beta";
const SOCKET_A = "/run/realm/alpha.sock";
const SOCKET_B = "/run/realm/beta.sock";
const TOKEN_A = "realm-gateway-token-alpha-9f2a";
const TOKEN_B = "realm-gateway-token-beta-4c7d";
const BASE_TIME = "2026-12-28T12:00:00.000Z";

const STATUS_DONE: ToolOutcome = {
  outcome: "done",
  tool: "status",
  value: {
    snapshot: { state: "active", reason: "realm active", lastTransitionAt: BASE_TIME, contractVersion: "1.0.0" },
    display: { label: "realm active", reason: "realm active", lastTransitionAt: BASE_TIME },
  },
};

interface HttpResponse {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

interface DaemonStatusShape {
  readonly sessionId: string;
  readonly snapshot: { readonly state: string };
}

interface DaemonCall {
  readonly workspace: string;
  readonly socketPath: string;
  readonly tool: unknown;
}

interface FixtureOptions {
  readonly extraConfig?: Record<string, unknown>;
  readonly status?: (workspace: string) => Promise<DaemonStatusShape>;
  readonly call?: (workspace: string, tool: unknown) => Promise<ToolOutcome>;
  readonly now?: () => Date;
  readonly nowMs?: () => number;
  readonly receiptTtlSeconds?: number;
  readonly realAudit?: boolean;
  readonly tls?: boolean;
}

interface Fixture {
  readonly url: string;
  readonly stateDir: string;
  readonly audits: readonly AuditEntryInput[];
  readonly issued: readonly BindingReceipt[];
  readonly daemonCalls: readonly DaemonCall[];
}

interface BindingEntry {
  readonly workspace: string;
  readonly sessionId: string;
  readonly receipt: BindingReceipt;
}

interface ConnectOutcome {
  readonly response: HttpResponse;
  readonly body: Record<string, unknown>;
  readonly sessionId: string | undefined;
  readonly result: Record<string, unknown> | undefined;
  readonly bindings: readonly BindingEntry[];
}

function scratch(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-gateway-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function configFor(stateDir: string, extra: Record<string, unknown> = {}) {
  return loadGatewayConfig(
    JSON.stringify({
      host: "127.0.0.1",
      port: 0,
      path: "/mcp",
      stateDir,
      bots: [
        { botId: "bot-a", token: TOKEN_A, workspaces: [WS_A] },
        { botId: "bot-b", token: TOKEN_B, workspaces: [WS_B] },
      ],
      workspaces: { [WS_A]: SOCKET_A, [WS_B]: SOCKET_B },
      ...extra,
    }),
  );
}

async function startFixture(t: TestContext, options: FixtureOptions = {}): Promise<Fixture> {
  const stateDir = scratch(t);
  const audits: AuditEntryInput[] = [];
  const issued: BindingReceipt[] = [];
  const daemonCalls: DaemonCall[] = [];
  const authority = {
    signer: () => TEST_AUTHORITY_SOURCE.signer(),
    instanceOf: (sessionId: string) => TEST_AUTHORITY_SOURCE.instanceOf(sessionId),
    recordIssuance: (receipt: BindingReceipt): void => {
      issued.push(receipt);
    },
  };
  const auditWriter =
    options.realAudit === true
      ? (entry: AuditEntryInput): void => {
          appendAudit(stateDir, entry);
        }
      : (entry: AuditEntryInput): void => {
          audits.push(entry);
        };
  const status: (workspace: string) => Promise<DaemonStatusShape> =
    options.status ??
    ((workspace) => Promise.resolve({ sessionId: sessionIdOfWorkspace(workspace), snapshot: { state: "active" } }));
  const call: (workspace: string, tool: unknown) => Promise<ToolOutcome> = options.call ?? (() => Promise.resolve(STATUS_DONE));
  const createClient = (workspace: string, socketPath: string) => ({
    status: () => status(workspace),
    call: (tool: unknown) => {
      daemonCalls.push({ workspace, socketPath, tool });
      return call(workspace, tool);
    },
    close: () => undefined,
  });
  const extra: Record<string, unknown> = { ...(options.extraConfig ?? {}) };
  if (options.tls === true) {
    const certPath = join(stateDir, "cert.pem");
    const keyPath = join(stateDir, "key.pem");
    writeFileSync(certPath, LOOPBACK_CERT_PEM);
    writeFileSync(keyPath, LOOPBACK_KEY_PEM);
    extra["tls"] = { certPath, keyPath };
  }
  const config = configFor(stateDir, extra);
  const server = await createGatewayServer({
    config,
    authority,
    audit: auditWriter,
    createClient,
    now: options.now ?? ((): Date => new Date(BASE_TIME)),
    ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
    ...(options.receiptTtlSeconds === undefined ? {} : { receiptTtlSeconds: options.receiptTtlSeconds }),
  });
  t.after(async () => {
    await server.close();
  });
  const scheme = options.tls === true ? "https" : "http";
  return {
    url: `${scheme}://127.0.0.1:${String(server.listening.port)}/mcp`,
    stateDir,
    audits,
    issued,
    daemonCalls,
  };
}

interface PostOptions {
  readonly token?: string;
  readonly headers?: Record<string, string>;
}

function post(url: string, payload: unknown, options: PostOptions = {}): Promise<HttpResponse> {
  const target = new URL(url);
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(body)),
    ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
    ...(options.headers ?? {}),
  };
  const requestOptions: RequestOptions = {
    hostname: target.hostname,
    port: target.port,
    path: `${target.pathname}${target.search}`,
    method: "POST",
    headers,
    agent: false,
  };
  // Executor form: tsconfig's ES2023 lib has no Promise.withResolvers.
  return new Promise<HttpResponse>((resolve, reject) => {
    const onResponse = (response: IncomingMessage): void => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    };
    const request =
      target.protocol === "https:"
        ? httpsRequest({ ...requestOptions, ca: LOOPBACK_CERT_PEM }, onResponse)
        : httpRequest(requestOptions, onResponse);
    request.on("error", reject);
    request.end(body);
  });
}

function get(url: string): Promise<HttpResponse> {
  const target = new URL(url);
  const requestOptions: RequestOptions = {
    hostname: target.hostname,
    port: target.port,
    path: `${target.pathname}${target.search}`,
    method: "GET",
    agent: false,
  };
  // Executor form: tsconfig's ES2023 lib has no Promise.withResolvers.
  return new Promise<HttpResponse>((resolve, reject) => {
    const onResponse = (response: IncomingMessage): void => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    };
    const request =
      target.protocol === "https:"
        ? httpsRequest({ ...requestOptions, ca: LOOPBACK_CERT_PEM }, onResponse)
        : httpRequest(requestOptions, onResponse);
    request.on("error", reject);
    request.end();
  });
}

function rpc(id: number, method: string, params?: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) };
}

function recordOf(value: unknown): Record<string, unknown> {
  assert.equal(typeof value, "object");
  assert.notEqual(value, null);
  return value as Record<string, unknown>;
}

function jsonOf(response: HttpResponse): Record<string, unknown> {
  return recordOf(JSON.parse(response.body) as unknown);
}

function resultOf(body: Record<string, unknown>): Record<string, unknown> {
  return recordOf(body["result"]);
}

function errorOf(body: Record<string, unknown>): Record<string, unknown> {
  return recordOf(body["error"]);
}

async function connect(
  fixture: Fixture,
  token: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<ConnectOutcome> {
  const response = await post(fixture.url, rpc(1, "initialize", { protocolVersion: "2025-11-25", ...params }), { token, headers });
  const body = jsonOf(response);
  const rawResult = body["result"];
  const result = rawResult === undefined ? undefined : recordOf(rawResult);
  const header = response.headers["mcp-session-id"];
  const sessionId = typeof header === "string" ? header : undefined;
  let bindings: readonly BindingEntry[] = [];
  if (result !== undefined) {
    const meta = recordOf(result["_meta"]);
    const binding = recordOf(meta["realm/binding"]);
    const list = binding["receipts"];
    assert.ok(Array.isArray(list));
    bindings = list.map((entry: unknown) => {
      const record = recordOf(entry);
      return {
        workspace: record["workspace"] as string,
        sessionId: record["sessionId"] as string,
        receipt: record["receipt"] as BindingReceipt,
      };
    });
  }
  return { response, body, sessionId, result, bindings };
}

async function listTools(fixture: Fixture, token: string, sessionId?: string): Promise<{ readonly response: HttpResponse; readonly body: Record<string, unknown> }> {
  const response = await post(fixture.url, rpc(2, "tools/list", {}), {
    token,
    ...(sessionId === undefined ? {} : { headers: { "mcp-session-id": sessionId } }),
  });
  return { response, body: jsonOf(response) };
}

function presentationOf(receipt: BindingReceipt, nowIso: string) {
  return {
    workspace: receipt.workspace,
    sessionId: receipt.sessionId,
    host: receipt.host,
    now: new Date(nowIso),
    bindingLive: true,
    authority: TEST_AUTHORITY,
    skewSeconds: 0,
  };
}

void test("FAB-15: a missing or unknown bot token is 401 and reveals no tool detail", async (t) => {
  const f = await startFixture(t);
  const missing = await post(f.url, rpc(1, "tools/list", {}));
  assert.equal(missing.status, 401);
  assert.equal(missing.body.includes("tools"), false);
  for (const name of ["exec", "run_code", "read", "write", "edit", "list", "status", "retry", "checkpoint", "rollback", "heal", "git"]) {
    assert.equal(missing.body.includes(`"${name}"`), false);
  }
  const unknownToken = "not-a-configured-bot-token";
  const unknown = await post(f.url, rpc(1, "tools/list", {}), { token: unknownToken });
  assert.equal(unknown.status, 401);
  assert.equal(unknown.body, missing.body);
  assert.equal(unknown.body.includes(unknownToken), false);
  assert.ok(f.audits.some((entry) => entry.tool === "gateway.auth.refuse" && entry.outcome === "POLICY_DENIED"));
  assert.equal(JSON.stringify(f.audits).includes(unknownToken), false);

  const wrongPath = await post(f.url.replace("/mcp", "/other"), rpc(1, "tools/list", {}), { token: TOKEN_A });
  assert.equal(wrongPath.status, 404);
  assert.equal(wrongPath.body.includes("tools"), false);
});

void test("FAB-15/16: initialize issues a scoped Ed25519 binding receipt that verifies at the seam and expires", async (t) => {
  const f = await startFixture(t);
  const connected = await connect(f, TOKEN_A);
  assert.equal(connected.response.status, 200);
  const initResult = connected.result;
  assert.ok(initResult !== undefined);
  assert.equal(initResult["protocolVersion"], "2025-11-25");
  assert.ok(connected.sessionId !== undefined, "initialize returns an Mcp-Session-Id header");
  assert.equal(connected.bindings.length, 1);
  const binding = connected.bindings[0];
  assert.ok(binding !== undefined);
  assert.equal(binding.workspace, WS_A);
  assert.equal(binding.sessionId, sessionIdOfWorkspace(WS_A));
  const receipt = binding.receipt;
  assert.equal(receipt.workspace, WS_A);
  assert.equal(receipt.sessionId, sessionIdOfWorkspace(WS_A));
  assert.equal(receipt.host, "mcp-gateway");
  assert.equal(receipt.ttlSeconds, 300);
  assert.equal(Date.parse(receipt.expiresAt) - Date.parse(receipt.issuedAt), 300_000);
  assert.equal(f.issued.length, 1);

  const accepted = verifyBindingReceipt(receipt, presentationOf(receipt, BASE_TIME));
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.reason, "accepted");

  const expired = verifyBindingReceipt(receipt, presentationOf(receipt, new Date(Date.parse(receipt.expiresAt) + 1000).toISOString()));
  assert.equal(expired.accepted, false);
  assert.equal(expired.reason, "expired");

  const tampered = { ...receipt, workspace: WS_B };
  const tamperedVerdict = verifyBindingReceipt(tampered, presentationOf(tampered, BASE_TIME));
  assert.equal(tamperedVerdict.accepted, false);
  assert.equal(tamperedVerdict.reason, "digest-mismatch");

  const badSignature = { ...receipt, signature: "0".repeat(128) };
  const signatureVerdict = verifyBindingReceipt(badSignature, presentationOf(badSignature, BASE_TIME));
  assert.equal(signatureVerdict.accepted, false);
  assert.equal(signatureVerdict.reason, "unauthenticated");

  const listed = await listTools(f, TOKEN_A, connected.sessionId);
  assert.equal(listed.response.status, 200);
  const result = resultOf(listed.body);
  const tools = result["tools"];
  assert.ok(Array.isArray(tools));
  const names = tools.map((tool: unknown) => recordOf(tool)["name"] as string).sort();
  assert.deepEqual(
    names,
    MCP_TOOL_DESCRIPTORS.map((descriptor) => descriptor.name).sort(),
  );

  const modern = await post(
    f.url,
    rpc(3, "tools/list", { _meta: { [META_PROTOCOL_VERSION]: MCP_MODERN_VERSION } }),
    { token: TOKEN_A, headers: { "mcp-session-id": connected.sessionId } },
  );
  const modernResult = resultOf(jsonOf(modern));
  assert.equal(modernResult["resultType"], "complete");

  const issueLines = f.audits.filter((entry) => entry.tool === "gateway.receipt.issue");
  assert.equal(issueLines.length, 1);
  const issueLine = issueLines[0];
  assert.ok(issueLine !== undefined, "expected one receipt issue audit line");
  assert.equal(issueLine.outcome, "ok");
  assert.equal(issueLine.host, "bot-a");
  const serialized = JSON.stringify(f.audits);
  assert.equal(serialized.includes(TOKEN_A), false);
  assert.equal(serialized.includes(receipt.signature), false);
  assert.equal(serialized.includes(receipt.digest), false);
  assert.equal(serialized.includes(receipt.checksDigest), false);
  assert.equal(serialized.includes(JSON.stringify(receipt)), false);
  assert.equal(serialized.includes("Bearer"), false);
});

void test("FAB-15: an allowed tools/call is forwarded to the daemon through the injected client", async (t) => {
  const f = await startFixture(t);
  const connected = await connect(f, TOKEN_A);
  assert.ok(connected.sessionId !== undefined);
  const called = await post(f.url, rpc(2, "tools/call", { name: "status", arguments: {} }), {
    token: TOKEN_A,
    headers: { "mcp-session-id": connected.sessionId },
  });
  assert.equal(called.status, 200);
  const result = resultOf(jsonOf(called));
  assert.equal(result["isError"], false);
  const structured = recordOf(result["structuredContent"]);
  assert.equal(structured["outcome"], "done");
  assert.equal(f.daemonCalls.length, 1);
  const forwarded = f.daemonCalls[0];
  assert.ok(forwarded !== undefined);
  assert.equal(forwarded.workspace, WS_A);
  assert.equal(forwarded.socketPath, SOCKET_A);
  assert.deepEqual(forwarded.tool, { status: {} });
  const callLines = f.audits.filter((entry) => entry.tool === "gateway.call");
  assert.equal(callLines.length, 1);
  const callLine = callLines[0];
  assert.ok(callLine !== undefined, "expected one gateway call audit line");
  assert.equal(callLine.outcome, "ok");
  assert.equal(callLine.host, "bot-a");
  assert.equal(callLine.path, WS_A);
});

void test("FAB-16: bot A naming bot B's workspace is POLICY_DENIED and audited", async (t) => {
  const f = await startFixture(t);
  const connected = await connect(f, TOKEN_A);
  assert.ok(connected.sessionId !== undefined);

  const named = await connect(f, TOKEN_A, { workspace: WS_B });
  assert.equal(named.response.status, 200);
  const error = errorOf(named.body);
  const data = recordOf(error["data"]);
  assert.equal(data["code"], "POLICY_DENIED");
  assert.equal(named.bindings.length, 0);
  assert.equal(f.issued.length, 1, "only bot A's own initialization receipt was issued");

  const called = await post(f.url, rpc(2, "tools/call", { name: "status", arguments: {}, workspace: WS_B }), {
    token: TOKEN_A,
    headers: { "mcp-session-id": connected.sessionId },
  });
  assert.equal(called.status, 200);
  const result = resultOf(jsonOf(called));
  assert.equal(result["isError"], true);
  const structured = recordOf(result["structuredContent"]);
  assert.equal(structured["code"], "POLICY_DENIED");
  assert.equal(f.daemonCalls.length, 0, "a cross-project call never reaches a daemon");
  const deniedLines = f.audits.filter((entry) => entry.tool === "gateway.call" && entry.outcome === "POLICY_DENIED" && entry.path === WS_B);
  assert.equal(deniedLines.length, 1);
  assert.equal(deniedLines[0]?.host, "bot-a");

  const bConnected = await connect(f, TOKEN_B);
  assert.ok(bConnected.sessionId !== undefined);
  assert.equal(bConnected.bindings[0]?.workspace, WS_B);
  const bAllowed = await post(f.url, rpc(2, "tools/call", { name: "status", arguments: {} }), {
    token: TOKEN_B,
    headers: { "mcp-session-id": bConnected.sessionId },
  });
  assert.equal(resultOf(jsonOf(bAllowed))["isError"], false);
  assert.equal(f.daemonCalls.length, 1);
  assert.equal(f.daemonCalls[0]?.workspace, WS_B);
});

void test("FAB-16: a multi-workspace token gets one scoped receipt per allowed workspace and may call each", async (t) => {
  const multiToken = "realm-gateway-token-multi-1b5e";
  const bots = [{ botId: "bot-multi", token: multiToken, workspaces: [WS_A, WS_B] }];
  const f = await startFixture(t, { extraConfig: { bots } });
  const connected = await connect(f, multiToken);
  assert.ok(connected.sessionId !== undefined);
  assert.equal(connected.bindings.length, 2);
  assert.deepEqual(
    connected.bindings.map((entry) => entry.workspace).sort(),
    [WS_A, WS_B].sort(),
  );
  for (const entry of connected.bindings) {
    assert.equal(entry.receipt.workspace, entry.workspace);
    assert.equal(entry.receipt.sessionId, sessionIdOfWorkspace(entry.workspace));
    assert.equal(verifyBindingReceipt(entry.receipt, presentationOf(entry.receipt, BASE_TIME)).accepted, true);
  }
  const called = await post(f.url, rpc(2, "tools/call", { name: "status", arguments: {}, workspace: WS_B }), {
    token: multiToken,
    headers: { "mcp-session-id": connected.sessionId },
  });
  assert.equal(resultOf(jsonOf(called))["isError"], false);
  assert.equal(f.daemonCalls.length, 1);
  assert.equal(f.daemonCalls[0]?.workspace, WS_B);
  const serialized = JSON.stringify(f.audits);
  assert.equal(serialized.includes(multiToken), false);
  for (const entry of connected.bindings) {
    assert.equal(serialized.includes(entry.receipt.signature), false);
    assert.equal(serialized.includes(entry.receipt.digest), false);
  }
});

void test("FAB-17: audit lines written through appendAudit carry no token or receipt content", async (t) => {
  const f = await startFixture(t, { realAudit: true });
  const connected = await connect(f, TOKEN_A);
  const receipt = connected.bindings[0]?.receipt;
  assert.ok(receipt !== undefined);
  const denied = await post(f.url, rpc(2, "tools/call", { name: "status", arguments: {}, workspace: WS_B }), {
    token: TOKEN_A,
    headers: { "mcp-session-id": connected.sessionId ?? "" },
  });
  assert.equal(denied.status, 200);
  const text = readFileSync(auditFileOf(f.stateDir, "gateway"), "utf8");
  const lines = text.trimEnd().split("\n");
  assert.ok(lines.length >= 2);
  const events = lines.map((line) => recordOf(JSON.parse(line) as unknown));
  assert.ok(events.some((event) => event["tool"] === "gateway.receipt.issue" && event["outcome"] === "ok"));
  assert.ok(events.some((event) => event["tool"] === "gateway.call" && event["outcome"] === "POLICY_DENIED"));
  assert.equal(text.includes(TOKEN_A), false);
  assert.equal(text.includes("Bearer"), false);
  assert.equal(text.includes(receipt.signature), false);
  assert.equal(text.includes(receipt.digest), false);
  assert.equal(text.includes(receipt.checksDigest), false);
});

void test("FAB-17: per-bot rate limit is deterministic, isolated per bot and audited", async (t) => {
  let clockMs = Date.parse(BASE_TIME);
  const bots = [
    { botId: "bot-a", token: TOKEN_A, workspaces: [WS_A], rateLimit: { capacity: 1, refillPerSecond: 1 } },
    { botId: "bot-b", token: TOKEN_B, workspaces: [WS_B] },
  ];
  const f = await startFixture(t, { extraConfig: { bots }, nowMs: () => clockMs });
  const first = await listTools(f, TOKEN_A);
  assert.equal(first.response.status, 200);
  const second = await listTools(f, TOKEN_A);
  assert.equal(second.response.status, 429);
  assert.equal(recordOf(recordOf(second.body["error"])["data"])["code"], "POLICY_DENIED");
  assert.equal(second.response.body.includes("tools"), false);
  assert.equal(second.response.body.includes("read"), false);

  const other = await listTools(f, TOKEN_B);
  assert.equal(other.response.status, 200, "another bot's bucket is untouched");

  clockMs += 1000;
  const third = await listTools(f, TOKEN_A);
  assert.equal(third.response.status, 200, "one second refills one request");

  const rateLines = f.audits.filter((entry) => entry.tool === "gateway.rate.refuse");
  assert.equal(rateLines.length, 1);
  const rateLine = rateLines[0];
  assert.ok(rateLine !== undefined, "expected one rate-refusal audit line");
  assert.equal(rateLine.host, "bot-a");
  assert.equal(rateLine.outcome, "POLICY_DENIED");
});

void test("FAB-17: daemon unreachable fails closed with a structured error and no tool output", async (t) => {
  const downStatus = await startFixture(t, {
    status: () => Promise.reject(new RealmError("REALM_NOT_ACTIVE")),
  });
  const refused = await connect(downStatus, TOKEN_A);
  assert.equal(refused.response.status, 200);
  const error = errorOf(refused.body);
  assert.equal(recordOf(error["data"])["code"], "REALM_NOT_ACTIVE");
  assert.equal(refused.result, undefined);
  assert.equal(refused.bindings.length, 0);
  assert.equal(downStatus.issued.length, 0);
  assert.ok(downStatus.audits.some((entry) => entry.tool === "gateway.receipt.refuse" && entry.outcome === "REALM_NOT_ACTIVE"));
  assert.equal(refused.response.body.includes("tools"), false);

  const downCall = await startFixture(t, {
    call: () => Promise.reject(new Error("daemon socket gone")),
  });
  const connected = await connect(downCall, TOKEN_A);
  assert.ok(connected.sessionId !== undefined);
  const called = await post(downCall.url, rpc(2, "tools/call", { name: "status", arguments: {} }), {
    token: TOKEN_A,
    headers: { "mcp-session-id": connected.sessionId },
  });
  assert.equal(called.status, 200);
  const result = resultOf(jsonOf(called));
  assert.equal(result["isError"], true);
  const structured = recordOf(result["structuredContent"]);
  assert.equal(structured["code"], "REALM_NOT_ACTIVE");
  assert.equal("outcome" in structured, false, "no tool output accompanies the refusal");
  assert.equal("value" in structured, false);
  assert.ok(downCall.audits.some((entry) => entry.tool === "gateway.call" && entry.outcome === "REALM_NOT_ACTIVE"));
});

void test("FAB-15: streamable HTTP answers SSE, refuses unknown or foreign sessions, and accepts notifications", async (t) => {
  const f = await startFixture(t);
  const sse = await post(f.url, rpc(1, "initialize", { protocolVersion: "2025-11-25" }), {
    token: TOKEN_A,
    headers: { accept: "text/event-stream" },
  });
  assert.equal(sse.status, 200);
  assert.match(String(sse.headers["content-type"]), /^text\/event-stream/);
  const dataLine = sse.body.split("\n").find((line) => line.startsWith("data: "));
  assert.ok(dataLine !== undefined);
  const envelope = recordOf(JSON.parse(dataLine.slice(6)) as unknown);
  assert.equal(envelope["jsonrpc"], "2.0");
  assert.equal(envelope["id"], 1);
  const result = resultOf(envelope);
  assert.ok(Array.isArray(recordOf(recordOf(result["_meta"])["realm/binding"])["receipts"]));
  const sessionHeader = sse.headers["mcp-session-id"];
  const sessionId = typeof sessionHeader === "string" ? sessionHeader : undefined;
  assert.ok(sessionId !== undefined);

  const unknownSession = await post(f.url, rpc(2, "tools/list", {}), {
    token: TOKEN_A,
    headers: { "mcp-session-id": "00000000-0000-4000-8000-000000000000" },
  });
  assert.equal(unknownSession.status, 404);
  assert.equal(unknownSession.body.includes("tools"), false);

  const bConnected = await connect(f, TOKEN_B);
  assert.ok(bConnected.sessionId !== undefined);
  const foreign = await post(f.url, rpc(2, "tools/list", {}), {
    token: TOKEN_A,
    headers: { "mcp-session-id": bConnected.sessionId },
  });
  assert.equal(foreign.status, 404);
  assert.ok(f.audits.some((entry) => entry.tool === "gateway.session.refuse" && entry.outcome === "POLICY_DENIED"));

  const notification = await post(f.url, { jsonrpc: "2.0", method: "notifications/initialized" }, {
    token: TOKEN_A,
    headers: { "mcp-session-id": sessionId },
  });
  assert.equal(notification.status, 202);
  assert.equal(notification.body, "");
});

void test("FAB-15: the configured listener serves HTTPS with the certificate and key paths", async (t) => {
  const f = await startFixture(t, { tls: true });
  assert.ok(f.url.startsWith("https://"));
  const connected = await connect(f, TOKEN_A);
  assert.equal(connected.response.status, 200);
  assert.equal(connected.bindings.length, 1);
  const receipt = connected.bindings[0]?.receipt;
  assert.ok(receipt !== undefined);
  assert.equal(verifyBindingReceipt(receipt, presentationOf(receipt, BASE_TIME)).accepted, true);
  const listed = await listTools(f, TOKEN_A, connected.sessionId);
  assert.ok(Array.isArray(resultOf(listed.body)["tools"]));
});

void test("FAB-15: GET /healthz is an unauthenticated liveness endpoint", async (t) => {
  const f = await startFixture(t);
  const healthUrl = new URL(f.url);
  healthUrl.pathname = "/healthz";
  const health = await get(healthUrl.toString());
  assert.equal(health.status, 200);
  assert.deepEqual(jsonOf(health), { ok: true });
  const postHealth = await post(healthUrl.toString(), {}, {});
  assert.equal(postHealth.status, 405);
  assert.equal(postHealth.headers.allow, "GET");
  assert.equal(f.audits.length, 0);
  const unauthorized = await post(f.url, rpc(1, "initialize"), {});
  assert.equal(unauthorized.status, 401);
  const missingUrl = new URL(f.url);
  missingUrl.pathname = "/missing";
  const missing = await get(missingUrl.toString());
  assert.equal(missing.status, 404);
});

void test("FAB-15: gateway config is strictly validated without echoing a token", () => {
  assert.throws(
    () =>
      loadGatewayConfig(
        JSON.stringify({
          host: "127.0.0.1",
          port: 0,
          bots: [{ botId: "bot-a", token: TOKEN_A, workspaces: [WS_A] }],
          workspaces: { [WS_A]: SOCKET_A },
          unexpected: true,
        }),
      ),
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID" && !error.message.includes(TOKEN_A),
  );
  assert.throws(
    () =>
      loadGatewayConfig(
        JSON.stringify({
          host: "127.0.0.1",
          port: 0,
          bots: [{ botId: "bot-a", token: TOKEN_A, workspaces: [WS_B] }],
          workspaces: { [WS_A]: SOCKET_A },
        }),
      ),
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
});
