// MCP stdio server (TOOL-05; P5-D2, P5-D9, P5-D11). Newline-delimited JSON-RPC 2.0 over
// stdio. The server is dual-era (docs/integration/mcp.md, "Protocol eras and result
// shapes"): it serves revision 2026-07-28 statelessly, with the protocol version in each
// request's `_meta`, and it answers the `initialize` handshake of the legacy revisions that
// hosts such as Claude Code still speak. src/mcp/protocol.ts holds the version constants and
// every result shape. Framing follows mcp.md Q2 by reference (P5-D2): stdin is
// split on newlines into JSON-RPC messages, so a payload with an embedded newline can
// never arrive as one message (its fragments fail parsing and are rejected below);
// stdout carries exactly one newline-terminated JSON object per reply and nothing else;
// diagnostics go to stderr; the server stops when stdin closes. The surface holds no
// tool logic (P5-D11): each tool request becomes the ToolCall map unchanged, schema
// validation still runs inside the pipeline, and the only dispatcher member called is
// `call` (D-88).

import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { ToolCall, ToolName } from "../contract/validate.js";
import { makeRealmError, RealmError } from "../core/errors.js";
import { isCorrelationId, newCorrelationId } from "../observe/ids.js";
import type { ToolDispatcher } from "../tools/dispatch.js";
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
  type McpToolAnnotations,
  type McpToolDescriptor,
} from "./protocol.js";

// The dispatcher surface this module may touch: `call` only (P5-D11, D-88).
export type McpDispatcher = Pick<ToolDispatcher, "call">;

const TOOL_NAMES: readonly ToolName[] = ["exec", "run_code", "read", "write", "edit", "list", "status", "retry", "checkpoint_create", "checkpoint_restore", "checkpoint_list", "rollback", "heal", "skills_list", "skills_read", "lessons_search", "lessons_read", "kb_search", "git"];

function isToolName(value: string): value is ToolName {
  return (TOOL_NAMES as readonly string[]).includes(value);
}

// Tool input schemas, a description of the frozen src/contract/tools.schema.json $defs (D-13) that a host and a model
// can read without the schema's $ref and lookahead patterns. They state what the frozen schema enforces: no unknown keys,
// the same required keys, and the same types and bounds (test/mcp/descriptors.test.ts pins the two together). The
// dispatcher re-validates every call, so a drift would still fail closed in the pipeline, but only after the model had
// been told the wrong arguments. No schema has a combinator (oneOf, anyOf, allOf, not, if) or an enum at its root: the
// Anthropic Messages API rejects a tool whose input_schema root is one, with a 400 that fails the whole request, so the
// exec rule "exactly one form" is stated in prose and enforced by the dispatcher, as the frozen schema's if/then/else does.
const WORKSPACE_PATH = {
  type: "string",
  minLength: 1,
  description: "Workspace-relative path, no leading slash or drive, no .. segment",
} as const;

const KNOWLEDGE_NAME = {
  type: "string",
  minLength: 1,
  maxLength: 128,
  pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$",
  description: "One basename-safe name: no path separator, no leading dot",
} as const;

const KNOWLEDGE_QUERY = {
  type: "string",
  minLength: 1,
  maxLength: 256,
  description: "Literal text to find, matched case-insensitively",
} as const;

const TOOL_INPUT_SCHEMAS: Record<ToolName, Record<string, unknown>> = {
  exec: {
    type: "object",
    description:
      "Run a command. Two forms, exactly one: argv form { argv } (the program and its arguments, run directly) or shell form { shell: true, script } (a shell script, only when the policy allows it).",
    additionalProperties: false,
    properties: {
      argv: { type: "array", minItems: 1, items: { type: "string" }, description: "Argv form: the program and its arguments. Do not combine with shell or script." },
      shell: { const: true, description: "Shell form: set to true, and give script. Do not combine with argv." },
      script: { type: "string", minLength: 1, description: "Shell form: the script to run." },
    },
  },
  run_code: {
    type: "object",
    description:
      "Run code in one language. Give exactly one of code (an inline snippet) or path (a workspace file); the dispatcher refuses both or neither.",
    additionalProperties: false,
    required: ["language"],
    properties: {
      language: { type: "string", enum: ["typescript", "python", "rust", "elixir", "php", "csharp"], description: "The language to run." },
      code: { type: "string", minLength: 1, maxLength: 65536, description: "An inline snippet to run. Do not combine with path." },
      path: { ...WORKSPACE_PATH, maxLength: 4096, description: "A workspace-relative file to run: no leading slash or drive, no .. segment. Do not combine with code." },
      args: { type: "array", maxItems: 32, items: { type: "string", maxLength: 4096 }, description: "Arguments passed to the program." },
    },
  },
  read: {
    type: "object",
    additionalProperties: false,
    required: ["path", "maxBytes"],
    properties: {
      path: WORKSPACE_PATH,
      maxBytes: { type: "integer", minimum: 1, maximum: 1048576 },
    },
  },
  write: {
    type: "object",
    additionalProperties: false,
    required: ["path", "content"],
    properties: {
      path: WORKSPACE_PATH,
      content: { type: "string" },
      ifMatchSha256: { type: "string", pattern: "^[0-9a-f]{64}$", description: "64 lowercase hex chars" },
    },
  },
  edit: {
    type: "object",
    additionalProperties: false,
    required: ["path", "find", "replace"],
    properties: {
      path: WORKSPACE_PATH,
      find: { type: "string", minLength: 1, description: "Text to find; it must occur exactly once in the file." },
      replace: { type: "string", description: "Text spliced in place of the single occurrence." },
      ifMatchSha256: { type: "string", pattern: "^[0-9a-f]{64}$", description: "64 lowercase hex chars" },
    },
  },
  checkpoint_create: {
    type: "object",
    additionalProperties: false,
    required: ["id"],
    properties: {
      id: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$", description: "Checkpoint id to reserve." },
    },
  },
  checkpoint_restore: {
    type: "object",
    additionalProperties: false,
    required: ["id"],
    properties: {
      id: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$", description: "Checkpoint id to restore." },
    },
  },
  checkpoint_list: { type: "object", additionalProperties: false, properties: {} },
  rollback: {
    type: "object",
    description:
      "Roll back earlier writes by reverse-order replay. Give exactly one of seq or correlationId: seq is the checkpoint-chain sequence to roll back to (that call is kept), correlationId addresses a call by its audit correlation id and undoes that call too. dryRun returns the plan and mutates nothing.",
    additionalProperties: false,
    properties: {
      seq: { type: "integer", minimum: 0, description: "Chain sequence to roll back to; records above it are undone." },
      correlationId: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9_-]{1,64}$", description: "Correlation id of the call to undo, and every call after it." },
      dryRun: { type: "boolean", description: "Plan only: mutate nothing." },
    },
  },
  heal: {
    type: "object",
    description:
      "Run the bounded self-healing loop: diagnose, apply the typed repair of each failing check, re-diagnose. dryRun plans the repairs and mutates nothing.",
    additionalProperties: false,
    properties: {
      dryRun: { type: "boolean", description: "Plan only: mutate nothing." },
    },
  },
  skills_list: {
    type: "object",
    additionalProperties: false,
    properties: {
      query: KNOWLEDGE_QUERY,
    },
  },
  skills_read: {
    type: "object",
    additionalProperties: false,
    required: ["name"],
    properties: {
      name: KNOWLEDGE_NAME,
    },
  },
  lessons_search: {
    type: "object",
    additionalProperties: false,
    required: ["query"],
    properties: {
      query: KNOWLEDGE_QUERY,
      source: { type: "string", enum: ["local", "substrate"] },
    },
  },
  lessons_read: {
    type: "object",
    additionalProperties: false,
    required: ["name"],
    properties: {
      name: KNOWLEDGE_NAME,
    },
  },
  kb_search: {
    type: "object",
    additionalProperties: false,
    required: ["query"],
    properties: {
      query: KNOWLEDGE_QUERY,
    },
  },
  git: {
    type: "object",
    description:
      "Daemon-side git on the bound workspace. Give op and exactly that op's fields: status, diff (staged, path), log (limit), branch_list take no other fields; branch_create takes name and optional from; checkout takes name; add takes paths; commit takes message and optional paths; fetch, pull and push take none and act on origin's current branch only. No other operation exists: no merge, rebase, reset or force-push.",
    additionalProperties: false,
    required: ["op"],
    properties: {
      op: { type: "string", enum: ["status", "diff", "log", "branch_list", "branch_create", "checkout", "add", "commit", "fetch", "pull", "push"] },
      name: { type: "string", minLength: 1, maxLength: 255, description: "Branch or ref name (branch_create, checkout)." },
      from: { type: "string", minLength: 1, maxLength: 255, description: "Start point of a new branch (branch_create)." },
      message: { type: "string", minLength: 1, maxLength: 4096, description: "The whole commit message (commit)." },
      paths: { type: "array", minItems: 1, maxItems: 100, items: WORKSPACE_PATH, description: "Workspace-relative paths (add, commit)." },
      path: { ...WORKSPACE_PATH, description: "Workspace-relative path (diff)." },
      staged: { type: "boolean", description: "Diff the index instead of the worktree (diff)." },
      limit: { type: "integer", minimum: 1, maximum: 50, description: "Most log entries to return (log)." },
    },
  },
  list: {
    type: "object",
    additionalProperties: false,
    required: ["path", "depth"],
    properties: {
      path: WORKSPACE_PATH,
      depth: { type: "integer", minimum: 0 },
    },
  },
  status: { type: "object", additionalProperties: false, properties: {} },
  retry: { type: "object", additionalProperties: false, properties: {} },
};

const TOOL_DESCRIPTIONS: Record<ToolName, string> = {
  exec: "Run a sandboxed workload while the realm is active. Pass argv, or {shell: true, script} when the policy sets shellEnabled to true; argv [\"sh\", \"-c\", script] runs a shell without that setting.",
  run_code:
    "Run a snippet (code) or a workspace file (path) in TypeScript, Python, Rust, Elixir, PHP or C#, while the realm is active. The toolchains are baked into the sandbox image and run offline. Rust is compile-checked only: execution is unavailable in the noexec sandbox.",
  read: "Read a workspace file, capped at maxBytes.",
  write: "Atomically write a workspace file.",
  list: "List a workspace directory to the given depth.",
  status: "Return the lifecycle state with its shared display mapping.",
  retry: "Retry session creation from error state.",
  edit: "Replace the single occurrence of find in a workspace file, through the write path.",
  checkpoint_create: "Snapshot the workspace to a checkpoint id (requires a stopped sandbox).",
  checkpoint_restore: "Restore a checkpoint over the workspace (requires a stopped sandbox).",
  checkpoint_list: "List the bound session's checkpoints.",
  rollback: "Undo writes back to a checkpoint-chain seq or a call's correlation id; dryRun plans only.",
  heal: "Diagnose the realm and apply the typed repairs of its failing checks, bounded; dryRun plans only.",
  skills_list: "List host-local skills, optionally filtered by a literal query.",
  skills_read: "Read one host-local skill by name, capped at 64 KiB.",
  lessons_search: "Search lessons for a literal query: host-local by default, or substrate memory with source \"substrate\".",
  lessons_read: "Read one host-local lesson by name, capped at 64 KiB.",
  kb_search: "Search the bound workspace's markdown files for a literal query.",
  git: "Run one git operation on the bound workspace, daemon-side: status, diff, log, branch_list, branch_create, checkout, add, commit, fetch, pull (fast-forward only) or push. Network ops act on origin's current branch and require the gitCredentials allowlist.",
};

// Tool annotations (MCPA-01). These are hints for a host that chooses to use them (MCP specification: "all properties
// in ToolAnnotations are hints"; clients must treat them as untrusted unless the server is trusted). No code here or
// anywhere else in src reads them, and none of them is a protection: enforcement is the dispatcher's schema check, the
// shell gate, policy mode, the mutation gate, path locks and the sandbox. The table is static for the life of the
// process. Where behaviour depends on policy the value is the broader one, so an error costs an extra prompt and never
// skips a needed one. "Environment" means the project the host user cares about (workspace files, sandbox, running
// session); Realm's own audit and metric bookkeeping is excluded, otherwise no tool could be read-only. Basis per tool:
//   exec:   runs an arbitrary workload with the workspace mounted read-write (it can delete or overwrite any file) and
//           the policy may open network egress, so destructive and open world; two runs can differ, so not idempotent.
//   run_code: exec through the in-image language launcher: the same workspace and egress reach, so the same hints.
//   read:   returns a workspace file, changes nothing; closed domain (the bound workspace).
//   write:  replaces the whole content of the target (overwrite is destructive); the same path and content again leaves
//           the same file, so idempotent; closed domain.
//   list:   as read.
//   status: returns the controller snapshot, no effect.
//   retry:  not read-only (from error it starts the session sandbox) but it acts only on Realm's own session
//           container and never on workspace content, so not destructive; a repeat after success does nothing.
//   edit:   replaces one anchored occurrence through the write path (overwrite is destructive); a repeat
//           finds nothing to replace, so not idempotent; closed domain.
//   checkpoint_create: copies the workspace into Realm state without changing it, so not destructive; it
//           still requires a stopped sandbox (the library refuses a live one), and the id is reserved
//           once, so a repeat refuses rather than re-stating the same state.
//   checkpoint_restore: replaces the whole workspace tree (destructive); restoring the same checkpoint again
//           leaves the same tree, so idempotent.
//   checkpoint_list: as read.
//   rollback: restores or deletes workspace files by replay (destructive); a repeat re-plans against a new
//           head, so not idempotent. The dryRun form only plans, but the broader value asks once for both.
//   heal:   mutates Realm state (directory modes, private roots, daemon/session seams), so destructive;
//           a repeat on a healthy realm changes nothing, so idempotent; closed domain.
//   git:   spans read-only ops (status, diff, log, branch_list) and ops that rewrite the workspace's git state
//           or reach the network (push), so the broader hints: destructive and open world; a repeat can differ.
//   skills_list, skills_read, lessons_search, lessons_read, kb_search: the host-local knowledge tools
//           (Phase 96): each only reads pinned host files and returns capped content, so as read.
const TOOL_ANNOTATIONS: Record<ToolName, McpToolAnnotations> = {
  exec: Object.freeze({
    title: "Run command",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  }),
  run_code: Object.freeze({
    title: "Run code",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  }),
  read: Object.freeze({
    title: "Read file",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  }),
  write: Object.freeze({
    title: "Write file",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  }),
  list: Object.freeze({
    title: "List directory",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  }),
  status: Object.freeze({
    title: "Realm status",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  }),
  retry: Object.freeze({
    title: "Retry session start",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  }),
  edit: Object.freeze({
    title: "Edit file",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  }),
  checkpoint_create: Object.freeze({
    title: "Create checkpoint",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  }),
  checkpoint_restore: Object.freeze({
    title: "Restore checkpoint",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  }),
  checkpoint_list: Object.freeze({
    title: "List checkpoints",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  }),
  rollback: Object.freeze({
    title: "Roll back writes",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  }),
  heal: Object.freeze({
    title: "Heal realm",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  }),
  skills_list: Object.freeze({
    title: "List skills",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  }),
  skills_read: Object.freeze({
    title: "Read skill",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  }),
  lessons_search: Object.freeze({
    title: "Search lessons",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  }),
  lessons_read: Object.freeze({
    title: "Read lesson",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  }),
  kb_search: Object.freeze({
    title: "Search workspace knowledge",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  }),
  git: Object.freeze({
    title: "Git operation",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  }),
};

export const MCP_TOOL_DESCRIPTORS: readonly McpToolDescriptor[] = TOOL_NAMES.map((name) => ({
  name,
  title: TOOL_ANNOTATIONS[name].title,
  description: TOOL_DESCRIPTIONS[name],
  inputSchema: TOOL_INPUT_SCHEMAS[name],
  annotations: TOOL_ANNOTATIONS[name],
}));

export interface McpServer {
  readonly closed: Promise<void>;
  close(): void;
}

type RpcId = string | number | null;

interface ParsedRequest {
  readonly id: RpcId | undefined;
  readonly method: string;
  readonly params: unknown;
}

type MethodReply =
  | { readonly result: unknown }
  | { readonly error: { readonly code: number; readonly message: string; readonly data?: unknown } };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRpcId(value: unknown): value is RpcId {
  return typeof value === "string" || typeof value === "number" || value === null;
}

function parseRequest(message: unknown): ParsedRequest | null {
  if (!isRecord(message)) {
    return null;
  }
  if (message["jsonrpc"] !== "2.0" || typeof message["method"] !== "string") {
    return null;
  }
  if ("id" in message && message["id"] !== undefined && !isRpcId(message["id"])) {
    return null;
  }
  const id = message["id"] === undefined ? undefined : (message["id"] as RpcId);
  return { id, method: message["method"], params: message["params"] };
}

// Per-process protocol state. An `initialize` handshake selects a legacy revision for the rest of the stdio
// process (the versioning page's "Dual-era" section); a request that carries modern `_meta` never reads it.
interface Session {
  legacyVersion: string | undefined;
  // Whether the client's `initialize` declared the `roots` capability.
  rootsCapable: boolean;
}

interface McpServerOptions {
  // Called exactly once with the client's root URIs, or with none when the client offers no roots: it did not declare
  // the capability, it speaks without a handshake, or its answer was an error.
  readonly onWorkspaceRoots?: (uris: readonly string[]) => void;
}

// The id of the one request the server sends to the client.
const ROOTS_REQUEST_ID = "realm/roots";

interface Context {
  readonly dispatcher: McpDispatcher;
  readonly diagnostics: Writable;
  readonly session: Session;
}

const MODERN: McpEra = { kind: "modern" };
const INVALID_PARAMS: MethodReply = { error: { code: -32602, message: "Invalid params" } };

function isEra(value: McpEra | MethodReply): value is McpEra {
  return "kind" in value;
}

// The era a request after the handshake is served in. A request that names a protocol version in `_meta` is
// modern, and the server implements exactly one modern revision, so any other version is answered with the list
// of versions it serves. A request without one follows the handshake the client made; a client that made none is
// served in the server's own revision, so a bare client that skips both still gets an answer.
function eraOf(params: unknown, session: Session): McpEra | MethodReply {
  const meta = isRecord(params) ? params["_meta"] : undefined;
  if (isRecord(meta) && META_PROTOCOL_VERSION in meta) {
    const requested = meta[META_PROTOCOL_VERSION];
    if (typeof requested !== "string") {
      return INVALID_PARAMS;
    }
    return requested === MCP_MODERN_VERSION ? MODERN : { error: unsupportedVersionError(requested) };
  }
  return session.legacyVersion === undefined ? MODERN : { kind: "legacy", version: session.legacyVersion };
}

// The legacy handshake: answer the requested revision when it is one the server serves, else the newest legacy
// one, and serve every later request without modern `_meta` in that revision.
function handshake(session: Session, params: unknown): MethodReply {
  if (!isRecord(params) || typeof params["protocolVersion"] !== "string") {
    return INVALID_PARAMS;
  }
  const version = negotiateLegacyVersion(params["protocolVersion"]);
  session.legacyVersion = version;
  const capabilities = params["capabilities"];
  session.rootsCapable = isRecord(capabilities) && isRecord(capabilities["roots"]);
  return { result: initializeResult(version) };
}

async function callTool(ctx: Context, era: McpEra, params: unknown): Promise<MethodReply> {
  if (!isRecord(params) || typeof params["name"] !== "string" || !isToolName(params["name"])) {
    return INVALID_PARAMS;
  }
  const args = params["arguments"] === undefined ? {} : params["arguments"];
  if (!isRecord(args)) {
    return INVALID_PARAMS;
  }
  // The ToolCall map crosses unchanged; validation runs inside the pipeline (P5-D11).
  // The caller's join key travels beside it as dispatcher context, never inside it, so the
  // frozen ToolCall schema never sees it.
  const call = { [params["name"]]: args } as ToolCall;
  try {
    return { result: toolCallResult(era, await ctx.dispatcher.call(call, { correlationId: callerCorrelationId(params) })) };
  } catch (error: unknown) {
    if (error instanceof RealmError) {
      return { result: toolErrorResult(era, error) };
    }
    ctx.diagnostics.write("mcp: tool call failed reason=internal\n");
    return { error: { code: -32603, message: "Internal error" } };
  }
}

// The caller's join key for the audit lines of this call (Phase 64). It travels in the
// request `_meta`, outside the frozen ToolCall map: a valid id is passed through as the
// call's correlation id, anything else (absent or malformed) mints a fresh one here via
// observe/ids. The call is never refused for it, an id-less session keeps working, and no
// placeholder upId, host or kid is invented for it. ACP framing is unchanged (X12).
function callerCorrelationId(params: Record<string, unknown>): string {
  const meta = params["_meta"];
  const supplied = isRecord(meta) ? meta["correlationId"] : undefined;
  return isCorrelationId(supplied) ? supplied : newCorrelationId();
}

async function dispatchMethod(
  ctx: Context,
  method: string,
  params: unknown,
  eraSnapshot?: McpEra | MethodReply,
): Promise<MethodReply> {
  if (method === "initialize") {
    return handshake(ctx.session, params);
  }
  // An era captured when the request was fired, never re-read at completion: a handshake landing while a
  // pipelined call is in flight must not restamp that call's reply.
  const era = eraSnapshot ?? eraOf(params, ctx.session);
  if (!isEra(era)) {
    return era;
  }
  switch (method) {
    case "server/discover":
      return { result: discoverResult() };
    case "tools/list":
      return { result: toolListResult(era, MCP_TOOL_DESCRIPTORS) };
    case "tools/call":
      return callTool(ctx, era, params);
    case "ping":
      // The legacy revisions define ping; the modern schema does not.
      return era.kind === "legacy" ? { result: {} } : { error: { code: -32601, message: "Method not found" } };
    default:
      return { error: { code: -32601, message: "Method not found" } };
  }
}

function writeReply(output: Writable, id: RpcId, reply: MethodReply): void {
  // JSON.stringify never emits a raw newline, so every reply is one line (P5-D2). A broken output
  // stream reports through its error handler; writing here must never throw into dispatch.
  try {
    output.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...reply })}\n`);
  } catch {
    // The output error handler owns the failure; the reply is simply lost with it.
  }
}

type Line =
  | { readonly kind: "request"; readonly request: ParsedRequest }
  | { readonly kind: "roots"; readonly uris: readonly string[] };

function rootUris(response: Record<string, unknown>): readonly string[] {
  const result = response["result"];
  const roots = isRecord(result) ? result["roots"] : undefined;
  if (!Array.isArray(roots)) {
    return [];
  }
  return roots.flatMap((root: unknown) => (isRecord(root) && typeof root["uri"] === "string" ? [root["uri"]] : []));
}

// Parses one line. A line that is neither a request, a notification nor the awaited roots reply is answered or
// reported here and yields null.
function readLine(ctx: Context, line: string, output: Writable, rootsRequested: boolean, rootsRequestId: string): Line | null {
  if (line.trim() === "") {
    return null;
  }
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    // Fixed text only: the line is untrusted bytes and may carry a credential.
    ctx.diagnostics.write("mcp: rejected malformed line reason=SCHEMA_INVALID\n");
    // JSON-RPC answers a line that is not JSON with a parse error whose id is null.
    writeReply(output, null, { error: { code: -32700, message: "Parse error" } });
    return null;
  }
  if (isRecord(message) && !("method" in message) && message["id"] === rootsRequestId) {
    // A roots reply is honoured only when roots/list was actually sent; an unsolicited
    // one (before initialize, or without the roots capability) is dropped, never reported.
    return rootsRequested ? { kind: "roots", uris: rootUris(message) } : null;
  }
  const request = parseRequest(message);
  if (request === null) {
    if (isRecord(message) && "id" in message && isRpcId(message["id"])) {
      writeReply(output, message["id"], { error: { code: -32600, message: "Invalid Request" } });
    } else {
      ctx.diagnostics.write("mcp: rejected invalid request\n");
    }
    return null;
  }
  return { kind: "request", request };
}

export function createMcpServer(
  dispatcher: McpDispatcher,
  input: Readable,
  output: Writable,
  diagnostics: Writable = process.stderr,
  options: McpServerOptions = {},
): McpServer {
  const reader = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  const ctx: Context = { dispatcher, diagnostics, session: { legacyVersion: undefined, rootsCapable: false } };
  let resolveClosed: () => void = () => undefined;
  let rejectClosed: (error: Error) => void = () => undefined;
  const closed = new Promise<void>((resolve, reject) => {
    resolveClosed = resolve;
    rejectClosed = reject;
  });
  // A client that closed its end of the output takes no more replies: reading stops, so `closed` resolves and the
  // caller tears down.
  let outputFailed = false;
  output.on("error", () => {
    if (outputFailed) {
      return;
    }
    outputFailed = true;
    diagnostics.write("mcp: output stream failed\n");
    reader.close();
    // Resolve now, not after the in-flight calls settle in run(): a gated call that never finishes must
    // not hold `closed` (and therefore teardown) hostage after the output is gone.
    resolveClosed();
  });

  // Unpredictable per session: a predictable id would let any writer of this stdin inject a roots reply.
  const rootsRequestId = `${ROOTS_REQUEST_ID}/${newCorrelationId()}`;
  let rootsReported = false;
  let rootsRequested = false;
  const reportRoots = (uris: readonly string[]): void => {
    if (!rootsReported) {
      rootsReported = true;
      options.onWorkspaceRoots?.(uris);
    }
  };
  // Roots resolution is pending only until it has been reported once and a callback is present to report to
  // (the stdio host hands a callback over only when no --workspace already settled the workspace).
  const rootsPending = (): boolean => !rootsReported && options.onWorkspaceRoots !== undefined;

  // tools/call requests execute concurrently: a long call does not hold up the lines behind it on stdin, and each
  // reply carries its request id, so completion order may differ from arrival order. `initialize` alone is an
  // ordering barrier (its handshake selects the session's protocol revision). Every other line is handled at once.
  // Bounded like the daemon's MAX_IN_FLIGHT_FRAMES (src/daemon/daemon.ts, 64): a
  // stdin peer cannot pipeline unbounded tools/call dispatches.
  const MAX_IN_FLIGHT_FRAMES = 64;
  const pending = new Set<Promise<void>>();
  // The calls a client may still cancel. A cancelled call keeps running (the dispatcher has no abort), but its reply
  // is not sent.
  const cancellable = new Map<RpcId, { cancelled: boolean }>();
  const fire = (id: RpcId, method: string, params: unknown, eraSnapshot?: McpEra | MethodReply): void => {
    // JSON-RPC forbids reusing an in-flight id: refuse the second call rather than sharing the id
    // namespace, where a cancel for the id could not reach the first call.
    if (cancellable.has(id)) {
      if (!outputFailed) {
        writeReply(output, id, { error: { code: -32600, message: "Duplicate request id" } });
      }
      return;
    }
    const entry = { cancelled: false };
    cancellable.set(id, entry);
    const task = (async (): Promise<void> => {
      try {
        const reply = await dispatchMethod(ctx, method, params, eraSnapshot);
        if (!entry.cancelled && !outputFailed) {
          writeReply(output, id, reply);
        }
      } catch {
        // dispatchMethod turns failures into replies; a throw can only come from a broken output
        // or diagnostics stream, where no further report can be written either.
        try {
          diagnostics.write("mcp: tool call delivery failed\n");
        } catch {
          // The diagnostics stream is the broken one; the reply is simply lost with it.
        }
      }
    })();
    pending.add(task);
    void task.finally(() => {
      pending.delete(task);
      if (cancellable.get(id) === entry) {
        cancellable.delete(id);
      }
    });
  };

  // Ask a roots-capable client for its roots, once. Called on notifications/initialized, and again when a
  // roots-capable client calls a tool without ever sending that notification, so its roots are solicited
  // instead of waiting out the host's boot timer. Roots settle (reportRoots) only ever happens here, on the
  // client's reply, on the handshake of a client that declared no roots capability, or for a client with no
  // legacy handshake at all -- never on server/discover, which may precede an initialize that brings roots.
  const solicitRoots = (): void => {
    if (outputFailed) {
      return;
    }
    if (ctx.session.rootsCapable && !rootsRequested && rootsPending()) {
      rootsRequested = true;
      try {
        output.write(`${JSON.stringify({ jsonrpc: "2.0", id: rootsRequestId, method: "roots/list" })}\n`);
      } catch {
        rootsRequested = false;
        // The output error handler owns the failure.
      }
    }
  };

  const notified = (method: string, params: unknown): void => {
    if (method === "notifications/cancelled") {
      const id = isRecord(params) ? params["requestId"] : undefined;
      const entry = isRpcId(id) ? cancellable.get(id) : undefined;
      if (entry !== undefined) {
        entry.cancelled = true;
      }
      return;
    }
    if (method === "notifications/initialized") {
      solicitRoots();
    }
  };

  // The initialize handshake task, while it runs. initialize is a barrier -- calls fired before it finish
  // before the handshake is dispatched -- but the barrier runs as a pending task, not inline in handle(),
  // so the read loop keeps reading lines behind it: a notifications/cancelled sent while the barrier waits
  // is processed in wire order, before the cancelled call's reply can be written.
  let initializeTask: Promise<void> | null = null;

  const handle = async ({ id, method, params }: ParsedRequest): Promise<void> => {
    if (id === undefined) {
      // A notification carries no id, so it takes no reply.
      notified(method, params);
      return;
    }
    if (method === "initialize") {
      // No waiting for calls fired before the handshake: their era was captured at fire time, so a
      // hung pre-initialize call must not wedge the handshake (or, through it, the whole session).
      const task = (async (): Promise<void> => {
        try {
          const reply = await dispatchMethod(ctx, method, params);
          if (!outputFailed) {
            writeReply(output, id, reply);
          }
        } finally {
          if (ctx.session.legacyVersion !== undefined && !ctx.session.rootsCapable) {
            reportRoots([]);
          }
        }
      })();
      initializeTask = task;
      pending.add(task);
      void task.finally(() => {
        pending.delete(task);
        if (initializeTask === task) {
          initializeTask = null;
        }
      });
      return;
    }
    // A request pipelined behind initialize is dispatched only after the handshake settles, so its era is
    // the handshake's; notifications (handled above) and roots replies (handled in the read loop) are not held.
    // server/discover (and ping) are never held behind the handshake: a stateless probe pipelined
    // behind a slow initialize must still answer.
    if (initializeTask !== null && method !== "server/discover" && method !== "ping") {
      await initializeTask;
    }
    if (outputFailed) {
      return;
    }
    // A client that lists or calls tools without a handshake has no way to be asked for roots, so a pending
    // resolution settles on none; once settled it is no longer pending and nothing more is reported.
    // Exempt: server/discover/ping, and any request carrying modern `_meta` -- a modern client may
    // pipeline an initialize bringing roots behind this call, and settling now would boot at the cwd
    // before those roots arrive (the host's roots timer remains the fallback).
    const modernMeta = isRecord(params) && isRecord(params["_meta"]) && META_PROTOCOL_VERSION in params["_meta"];
    if (ctx.session.legacyVersion === undefined && !modernMeta && method !== "ping" && method !== "server/discover" && rootsPending()) {
      reportRoots([]);
    }
    if (method !== "tools/call") {
      if (pending.size >= MAX_IN_FLIGHT_FRAMES) {
        await Promise.race(pending);
      }
      if (outputFailed) {
        return;
      }
      const reply = await dispatchMethod(ctx, method, params);
      if (!outputFailed) {
        writeReply(output, id, reply);
      }
      return;
    }
    if (pending.size >= MAX_IN_FLIGHT_FRAMES) {
      await Promise.race(pending);
    }
    // A roots-capable client that skipped notifications/initialized is asked for its roots now, so the
    // session boots from them (or the host's timer) instead of waiting for a notification that never comes.
    solicitRoots();
    // The era is captured here, at fire time, and travels with the call: a handshake landing while the
    // call is in flight must not restamp its reply.
    fire(id, method, params, eraOf(params, ctx.session));
  };

  const run = async (): Promise<void> => {
    try {
      for await (const line of reader) {
        if (outputFailed) {
          break;
        }
        const read = readLine(ctx, line, output, rootsRequested, rootsRequestId);
        if (read === null) {
          continue;
        }
        if (read.kind === "roots") {
          reportRoots(read.uris);
        } else {
          await handle(read.request);
        }
      }
    } catch {
      if (outputFailed) {
        return;
      }
      try {
        diagnostics.write("mcp: input stream failed\n");
      } catch {
        // The diagnostics stream is broken too; nothing more can be reported.
      }
      rejectClosed(makeRealmError("MCP_INPUT_FAILED"));
      return;
    }
    if (outputFailed) {
      // `closed` already resolved in the error handler: in-flight calls must not hold it (or this
      // loop's tail) hostage, and their replies would go to the broken stream anyway.
      return;
    }
    // Stdin ended: the calls still in flight finish and write their replies before the close
    // resolves.
    await Promise.allSettled([...pending]);
    resolveClosed();
  };
  void run();
  return {
    closed,
    close: () => {
      reader.close();
    },
  };
}
