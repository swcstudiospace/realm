// Public streamable-HTTP MCP gateway (Phase 124, FAB-15..17). One HTTPS (or local HTTP for tests) listener
// serves initialize, tools/list and tools/call at the configured path, behind a per-bot bearer capability
// token and per-bot rate limit. A token is scoped to a set of canonical workspace roots; tools/list returns
// the Realm tool surface from src/mcp/server.ts and src/mcp/protocol.ts; an allowed tools/call is forwarded
// through the injected daemon client to that workspace's daemon. On initialize the gateway returns one
// short-lived binding receipt (src/core/binding-receipt.ts) per allowed workspace, scoped to that workspace
// and its session, never a raw daemon credential. Every issuance and refusal is audited through the injected
// writer without token or receipt content. The library reads no environment and no clock of its own: the
// listener config, daemon client factory, receipt authority, audit writer and clocks all arrive as arguments.

import { Buffer } from "node:buffer";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AuditOutcome } from "../audit/log.js";
import type { BindingReceipt } from "../core/binding-receipt.js";
import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import { MCP_TOOL_DESCRIPTORS } from "../mcp/server.js";
import {
  discoverResult,
  initializeResult,
  MCP_MODERN_VERSION,
  META_PROTOCOL_VERSION,
  negotiateLegacyVersion,
  toolCallResult,
  toolErrorResult,
  toolListResult,
  unsupportedVersionError,
  type McpEra,
} from "../mcp/protocol.js";
import { sessionIdOfWorkspace } from "../session/paths.js";
import type { ToolOutcome } from "../tools/dispatch.js";
import { createGatewayAudit, type GatewayAuditEvent, type GatewayAuditWriter } from "./audit.js";
import type { GatewayConfig, GatewayRateLimit } from "./config.js";
import { createBotRateLimiter } from "./rate-limit.js";
import { GATEWAY_RECEIPT_DEFAULT_TTL_SECONDS, issueGatewayReceipt, type GatewayReceiptAuthority } from "./receipts.js";

// The daemon surface the gateway uses for one workspace's selection. DaemonClient and a test fake both fit.
export interface GatewayDaemonStatus {
  readonly sessionId: string;
  readonly snapshot: { readonly state: string };
}

export interface GatewayDaemonClient {
  status(): Promise<GatewayDaemonStatus>;
  call(tool: unknown, context?: { readonly correlationId?: string }): Promise<ToolOutcome>;
  close(): void;
}

// Builds the daemon client for one workspace root and its configured control socket path. Injected so tests
// use a fake daemon and production uses connectDaemon (src/cli/gateway.ts).
export type GatewayClientFactory = (workspace: string, socketPath: string) => GatewayDaemonClient;

export interface GatewayServerOptions {
  readonly config: GatewayConfig;
  readonly authority: GatewayReceiptAuthority;
  readonly audit: GatewayAuditWriter;
  readonly createClient: GatewayClientFactory;
  readonly now?: () => Date;
  readonly nowMs?: () => number;
  readonly receiptTtlSeconds?: number;
}

export interface GatewayListening {
  readonly host: string;
  readonly port: number;
  readonly path: string;
}

export interface GatewayServer {
  readonly listening: GatewayListening;
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 1_048_576;
const MAX_SESSIONS = 1024;
const META_BINDINGS = "realm/binding";
const META_WORKSPACE = "realm/workspace";
const SESSION_HEADER = "mcp-session-id";

interface BotIdentity {
  readonly botId: string;
  readonly workspaces: readonly string[];
  readonly quota: GatewayRateLimit;
  readonly tokenDigest: Buffer;
}

interface SessionState {
  readonly botId: string;
  readonly legacyVersion: string | undefined;
  readonly workspace?: string;
}

interface BindingBinding {
  readonly workspace: string;
  readonly sessionId: string;
  readonly receipt: BindingReceipt;
}

type RpcId = string | number | null;

interface ParsedRequest {
  readonly id: RpcId | undefined;
  readonly method: string;
  readonly params: unknown;
}

interface RpcErrorReply {
  readonly error: { readonly code: number; readonly message: string; readonly data?: unknown };
}

type MethodReply = { readonly result: unknown } | RpcErrorReply;

interface DispatchOutcome {
  readonly reply: MethodReply;
  readonly sessionId?: string;
}

const MODERN: McpEra = { kind: "modern" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRpcId(value: unknown): value is RpcId {
  return typeof value === "string" || typeof value === "number" || value === null;
}

function isEra(value: McpEra | RpcErrorReply): value is McpEra {
  return "kind" in value;
}

function isWorkspacePath(value: string): boolean {
  if (!value.startsWith("/") || value.length <= 1 || value.length > 4096) {
    return false;
  }
  if (value.split("/").slice(1).some((segment) => segment === "" || segment === "." || segment === "..")) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return true;
}

function parseRpcRequest(message: unknown): ParsedRequest | null {
  if (!isRecord(message) || message["jsonrpc"] !== "2.0" || typeof message["method"] !== "string") {
    return null;
  }
  if ("id" in message && message["id"] !== undefined && !isRpcId(message["id"])) {
    return null;
  }
  const id = message["id"] === undefined ? undefined : (message["id"] as RpcId);
  return { id, method: message["method"], params: message["params"] };
}

function errorCodeOf(error: unknown): ErrorCode {
  return error instanceof RealmError ? error.code : "REALM_NOT_ACTIVE";
}

function invalidParamsReply(): MethodReply {
  return { error: { code: -32602, message: "Invalid params" } };
}

function rpcErrorOf(code: ErrorCode): MethodReply {
  const error = makeRealmError(code);
  return { error: { code: -32000, message: error.code, data: { code: error.code, retryable: error.retryable } } };
}

function authenticate(header: string | undefined, bots: readonly BotIdentity[]): BotIdentity | undefined {
  const match = typeof header === "string" ? /^Bearer\s+(\S+)$/i.exec(header) : null;
  if (match === null) {
    return undefined;
  }
  const supplied = match[1];
  if (supplied === undefined) {
    return undefined;
  }
  const digest = createHash("sha256").update(supplied, "utf8").digest();
  let matched: BotIdentity | undefined;
  for (const bot of bots) {
    // Every configured bot is compared, each comparison constant-time over equal-length sha256 digests, so
    // neither the token length nor which record matched is observable from the response time.
    if (timingSafeEqual(digest, bot.tokenDigest) && matched === undefined) {
      matched = bot;
    }
  }
  return matched;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent) {
    response.end();
    return;
  }
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload)),
    "cache-control": "no-store",
  });
  response.end(payload);
}

function sendSse(response: ServerResponse, body: unknown): void {
  if (response.headersSent) {
    response.end();
    return;
  }
  const payload = `event: message\ndata: ${JSON.stringify(body)}\n\n`;
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
  });
  response.end(payload);
}

function readBody(request: IncomingMessage): Promise<Buffer | "too-large" | "failed"> {
  // Executor form: tsconfig's ES2023 lib has no Promise.withResolvers.
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;
    let settled = false;
    const finish = (value: Buffer | "too-large" | "failed"): void => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    request.on("data", (chunk: Buffer) => {
      if (tooLarge) {
        return;
      }
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      finish(tooLarge ? "too-large" : Buffer.concat(chunks));
    });
    request.on("error", () => {
      finish("failed");
    });
    request.on("aborted", () => {
      finish("failed");
    });
  });
}

type WorkspaceSelection = { readonly kind: "none" } | { readonly kind: "invalid" } | { readonly kind: "ok"; readonly workspace: string };

// The workspace a request names: `params.workspace` or `params._meta["realm/workspace"]`, never both disagreeing.
function workspaceFromParams(params: Record<string, unknown>): WorkspaceSelection {
  const meta = params["_meta"];
  const metaWorkspace = isRecord(meta) ? meta[META_WORKSPACE] : undefined;
  const direct = params["workspace"];
  if (direct === undefined && metaWorkspace === undefined) {
    return { kind: "none" };
  }
  if (typeof direct === "string" && metaWorkspace === undefined) {
    return { kind: "ok", workspace: direct };
  }
  if (typeof metaWorkspace === "string" && direct === undefined) {
    return { kind: "ok", workspace: metaWorkspace };
  }
  if (typeof direct === "string" && typeof metaWorkspace === "string" && direct === metaWorkspace) {
    return { kind: "ok", workspace: direct };
  }
  return { kind: "invalid" };
}

function eraOf(params: unknown, session: SessionState | undefined): McpEra | RpcErrorReply {
  const meta = isRecord(params) ? params["_meta"] : undefined;
  if (isRecord(meta) && META_PROTOCOL_VERSION in meta) {
    const requested = meta[META_PROTOCOL_VERSION];
    if (typeof requested !== "string") {
      return { error: { code: -32602, message: "Invalid params" } };
    }
    return requested === MCP_MODERN_VERSION ? MODERN : { error: unsupportedVersionError(requested) };
  }
  return session?.legacyVersion === undefined ? MODERN : { kind: "legacy", version: session.legacyVersion };
}

export async function createGatewayServer(options: GatewayServerOptions): Promise<GatewayServer> {
  const { config } = options;
  const now = options.now ?? ((): Date => new Date());
  const nowMs = options.nowMs ?? ((): number => Date.now());
  const receiptTtlSeconds = options.receiptTtlSeconds ?? GATEWAY_RECEIPT_DEFAULT_TTL_SECONDS;
  const record = createGatewayAudit(options.audit);
  const limiter = createBotRateLimiter(nowMs);
  const bots: readonly BotIdentity[] = config.bots.map((bot) => ({
    botId: bot.botId,
    workspaces: bot.workspaces,
    quota: bot.rateLimit ?? config.rateLimit,
    tokenDigest: createHash("sha256").update(bot.token, "utf8").digest(),
  }));
  const toolNames = new Set(MCP_TOOL_DESCRIPTORS.map((descriptor) => descriptor.name));
  const sessions = new Map<string, SessionState>();

  const auditFor = (
    bot: BotIdentity,
    tool: GatewayAuditEvent["tool"],
    outcome: AuditOutcome,
    workspace: string | undefined,
  ): boolean =>
    record({
      tool,
      outcome,
      botId: bot.botId,
      ...(workspace !== undefined && isWorkspacePath(workspace) ? { workspace } : {}),
    });

  const denyRpc = (bot: BotIdentity, workspace: string | undefined, tool: GatewayAuditEvent["tool"], code: ErrorCode): MethodReply => {
    auditFor(bot, tool, code, workspace);
    return rpcErrorOf(code);
  };

  const initialize = async (bot: BotIdentity, params: unknown): Promise<DispatchOutcome> => {
    if (!isRecord(params) || typeof params["protocolVersion"] !== "string") {
      return { reply: invalidParamsReply() };
    }
    const version = negotiateLegacyVersion(params["protocolVersion"]);
    const selection = workspaceFromParams(params);
    if (selection.kind === "invalid") {
      return { reply: invalidParamsReply() };
    }
    let targets: readonly string[];
    if (selection.kind === "ok") {
      if (!bot.workspaces.includes(selection.workspace)) {
        return { reply: denyRpc(bot, selection.workspace, "gateway.request.refuse", "POLICY_DENIED") };
      }
      targets = [selection.workspace];
    } else {
      targets = bot.workspaces;
    }
    // Evaluate every target's live binding before issuing anything, so one unreachable daemon refuses the
    // whole connection instead of leaving a receipt issued for a workspace the bot cannot use.
    const resolvedTargets: Array<{ readonly workspace: string; readonly sessionId: string }> = [];
    for (const workspace of targets) {
      const socketPath = config.workspaces[workspace];
      if (socketPath === undefined) {
        return { reply: denyRpc(bot, workspace, "gateway.receipt.refuse", "POLICY_DENIED") };
      }
      let status: GatewayDaemonStatus;
      let client: GatewayDaemonClient | undefined;
      try {
        client = options.createClient(workspace, socketPath);
        status = await client.status();
      } catch (error: unknown) {
        const code = errorCodeOf(error);
        auditFor(bot, "gateway.receipt.refuse", code, workspace);
        return { reply: rpcErrorOf(code) };
      } finally {
        if (client !== undefined) {
          client.close();
        }
      }
      // Fail closed: a workspace whose daemon is not active, or whose session id is not this workspace's,
      // receives no receipt and the connection is refused as a whole.
      if (status.snapshot.state !== "active") {
        auditFor(bot, "gateway.receipt.refuse", "REALM_NOT_ACTIVE", workspace);
        return { reply: rpcErrorOf("REALM_NOT_ACTIVE") };
      }
      if (status.sessionId !== sessionIdOfWorkspace(workspace)) {
        auditFor(bot, "gateway.receipt.refuse", "POLICY_DENIED", workspace);
        return { reply: rpcErrorOf("POLICY_DENIED") };
      }
      resolvedTargets.push({ workspace, sessionId: status.sessionId });
    }
    const bindings: BindingBinding[] = [];
    for (const target of resolvedTargets) {
      const issued = issueGatewayReceipt({
        workspace: target.workspace,
        sessionId: target.sessionId,
        authority: options.authority,
        issuedAt: now(),
        ttlSeconds: receiptTtlSeconds,
      });
      if (!issued.ok) {
        auditFor(bot, "gateway.receipt.refuse", issued.code, target.workspace);
        return { reply: rpcErrorOf(issued.code) };
      }
      // The issuance is recorded before the credential is handed out; an unrecorded issuance is no issuance.
      if (!record({ tool: "gateway.receipt.issue", outcome: "ok", botId: bot.botId, workspace: target.workspace })) {
        return { reply: rpcErrorOf("AUDIT_WRITE_FAILED") };
      }
      bindings.push({ workspace: target.workspace, sessionId: target.sessionId, receipt: issued.receipt });
    }
    const sessionId = randomUUID();
    const onlyWorkspace = targets.length === 1 ? targets[0] : undefined;
    const sessionWorkspace = selection.kind === "ok" ? selection.workspace : onlyWorkspace;
    sessions.set(sessionId, {
      botId: bot.botId,
      legacyVersion: version,
      ...(sessionWorkspace === undefined ? {} : { workspace: sessionWorkspace }),
    });
    if (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (typeof oldest === "string" && oldest !== sessionId) {
        sessions.delete(oldest);
      }
    }
    const result = {
      ...initializeResult(version),
      _meta: { [META_BINDINGS]: { botId: bot.botId, receipts: bindings } },
    };
    return { reply: { result }, sessionId };
  };

  const callTool = async (bot: BotIdentity, session: SessionState | undefined, era: McpEra, params: unknown): Promise<MethodReply> => {
    if (!isRecord(params)) {
      return invalidParamsReply();
    }
    const toolName = params["name"];
    if (typeof toolName !== "string" || !toolNames.has(toolName)) {
      return invalidParamsReply();
    }
    const rawArgs = params["arguments"] === undefined ? {} : params["arguments"];
    if (!isRecord(rawArgs)) {
      return invalidParamsReply();
    }
    const selection = workspaceFromParams(params);
    if (selection.kind === "invalid") {
      return invalidParamsReply();
    }
    let workspace: string | undefined;
    if (selection.kind === "ok") {
      workspace = selection.workspace;
    } else if (session?.workspace !== undefined) {
      workspace = session.workspace;
    } else if (bot.workspaces.length === 1) {
      workspace = bot.workspaces[0];
    }
    if (workspace === undefined) {
      auditFor(bot, "gateway.call", "POLICY_DENIED", undefined);
      return { result: toolErrorResult(era, makeRealmError("POLICY_DENIED")) };
    }
    // A workspace outside the bot's token scope is a structured POLICY_DENIED refusal, audited, and never reaches a daemon.
    if (!bot.workspaces.includes(workspace)) {
      auditFor(bot, "gateway.call", "POLICY_DENIED", workspace);
      return { result: toolErrorResult(era, makeRealmError("POLICY_DENIED")) };
    }
    const socketPath = config.workspaces[workspace];
    if (socketPath === undefined) {
      auditFor(bot, "gateway.call", "POLICY_DENIED", workspace);
      return { result: toolErrorResult(era, makeRealmError("POLICY_DENIED")) };
    }
    const call = { [toolName]: rawArgs };
    let outcome: ToolOutcome;
    let client: GatewayDaemonClient | undefined;
    try {
      client = options.createClient(workspace, socketPath);
      outcome = await client.call(call, {});
    } catch (error: unknown) {
      const code = errorCodeOf(error);
      auditFor(bot, "gateway.call", code, workspace);
      return { result: toolErrorResult(era, makeRealmError(code)) };
    } finally {
      if (client !== undefined) {
        client.close();
      }
    }
    const outcomeCode: AuditOutcome = outcome.outcome === "refused" ? outcome.code : "ok";
    auditFor(bot, "gateway.call", outcomeCode, workspace);
    return { result: toolCallResult(era, outcome) };
  };

  const dispatchRpc = async (
    bot: BotIdentity,
    session: SessionState | undefined,
    method: string,
    params: unknown,
  ): Promise<DispatchOutcome> => {
    if (method === "initialize") {
      return initialize(bot, params);
    }
    const era = eraOf(params, session);
    if (!isEra(era)) {
      return { reply: era };
    }
    switch (method) {
      case "server/discover":
        return { reply: { result: discoverResult() } };
      case "tools/list":
        return { reply: { result: toolListResult(era, MCP_TOOL_DESCRIPTORS) } };
      case "tools/call":
        return { reply: await callTool(bot, session, era, params) };
      case "ping":
        return { reply: era.kind === "legacy" ? { result: {} } : { error: { code: -32601, message: "Method not found" } } };
      default:
        return { reply: { error: { code: -32601, message: "Method not found" } } };
    }
  };

  const handleRequest = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const rawUrl = request.url ?? "";
    const queryAt = rawUrl.indexOf("?");
    const pathname = queryAt === -1 ? rawUrl : rawUrl.slice(0, queryAt);
    if (pathname === "/healthz") {
      if (request.method !== "GET") {
        response.setHeader("allow", "GET");
        sendJson(response, 405, { error: { code: "SCHEMA_INVALID", message: "Method not allowed" } });
        return;
      }
      sendJson(response, 200, { ok: true });
      return;
    }
    if (pathname !== config.path) {
      sendJson(response, 404, { error: { code: "SCHEMA_INVALID", message: "Not found" } });
      return;
    }
    if (request.method !== "POST") {
      response.setHeader("allow", "POST");
      sendJson(response, 405, { error: { code: "SCHEMA_INVALID", message: "Method not allowed" } });
      return;
    }
    const bot = authenticate(request.headers.authorization, bots);
    if (bot === undefined) {
      // A missing or unknown token is 401 and reveals no tool detail.
      record({ tool: "gateway.auth.refuse", outcome: "POLICY_DENIED" });
      sendJson(response, 401, { error: { code: "POLICY_DENIED", message: "Unauthorized" } });
      return;
    }
    if (!limiter.take(bot.botId, bot.quota)) {
      record({ tool: "gateway.rate.refuse", outcome: "POLICY_DENIED", botId: bot.botId });
      sendJson(response, 429, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32000, message: "Rate limit exceeded", data: { code: "POLICY_DENIED", retryable: false } },
      });
      return;
    }
    const body = await readBody(request);
    if (body === "too-large") {
      sendJson(response, 413, { error: { code: "SCHEMA_INVALID", message: "Request too large" } });
      return;
    }
    if (body === "failed") {
      sendJson(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    let message: unknown;
    try {
      message = JSON.parse(body.toString("utf8"));
    } catch {
      sendJson(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    const parsed = parseRpcRequest(message);
    if (parsed === null) {
      sendJson(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
      return;
    }
    if (parsed.id === undefined) {
      // A notification carries no reply; streamable HTTP accepts it with 202 and no body.
      response.writeHead(202);
      response.end();
      return;
    }
    const sessionHeader = request.headers[SESSION_HEADER];
    let session: SessionState | undefined;
    if (typeof sessionHeader === "string" && sessionHeader !== "") {
      const held = sessions.get(sessionHeader);
      if (held === undefined || held.botId !== bot.botId) {
        record({ tool: "gateway.session.refuse", outcome: "POLICY_DENIED", botId: bot.botId });
        sendJson(response, 404, {
          jsonrpc: "2.0",
          id: parsed.id,
          error: { code: -32000, message: "Invalid session", data: { code: "POLICY_DENIED" } },
        });
        return;
      }
      session = held;
    }
    const outcome = await dispatchRpc(bot, session, parsed.method, parsed.params);
    if (outcome.sessionId !== undefined) {
      response.setHeader("Mcp-Session-Id", outcome.sessionId);
    }
    const envelope = { jsonrpc: "2.0", id: parsed.id, ...outcome.reply };
    if (typeof request.headers.accept === "string" && request.headers.accept.includes("text/event-stream")) {
      sendSse(response, envelope);
    } else {
      sendJson(response, 200, envelope);
    }
  };

  let cert: Buffer | undefined;
  let key: Buffer | undefined;
  if (config.tls !== undefined) {
    try {
      cert = readFileSync(config.tls.certPath);
      key = readFileSync(config.tls.keyPath);
    } catch {
      throw makeRealmError("SCHEMA_INVALID");
    }
  }
  const handler = (request: IncomingMessage, response: ServerResponse): void => {
    void handleRequest(request, response).catch(() => {
      // Fixed text only: an error may carry request bytes or credential-shaped text.
      if (!response.headersSent) {
        sendJson(response, 500, { error: { code: "INTERNAL_ERROR", message: "Internal error" } });
      } else {
        response.end();
      }
    });
  };
  const server: HttpServer | HttpsServer =
    cert !== undefined && key !== undefined
      ? createHttpsServer({ cert, key }, handler)
      : createHttpServer(handler);
  // Executor form: tsconfig's ES2023 lib has no Promise.withResolvers.
  await new Promise<void>((resolve, reject) => {
    const onError = (): void => {
      server.removeListener("listening", onListening);
      reject(makeRealmError("INTERNAL_ERROR"));
    };
    const onListening = (): void => {
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(config.port, config.host);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.closeAllConnections();
    server.close();
    throw makeRealmError("INTERNAL_ERROR");
  }
  let closed = false;
  return {
    listening: { host: config.host, port: address.port, path: config.path },
    close: (): Promise<void> => {
      if (closed) {
        return Promise.resolve();
      }
      closed = true;
      sessions.clear();
      return new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      });
    },
  };
}
