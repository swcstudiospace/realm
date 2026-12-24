// Realm tools for Omp (OMPX-02; docs/integration/omp.md, Enforcement spike). Each tool hands its input
// to the daemon client as one frozen ToolCall (src/contract/validate.ts, tools.schema.json). The daemon
// validates the input, takes the lock, writes the audit lines and applies the state gate, so none of that
// is repeated here. The Omp parameter schemas are hints for the model; the daemon schema is the authority.
//
// Names. The sixteen names are the frozen ToolCall keys a model needs (retry and heal stay command-only). Omp gives an extension tool that
// shares a built-in's name the built-in's place (spike S1), so the Realm read, write and edit replace the
// built-ins of the same name. There is no glob tool, and retry and heal are commands, not tools.

import type { PolicyMode, ToolCall, ToolName } from "../contract/validate.js";
import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import type { ToolOutcome } from "../tools/dispatch.js";

export type RealmToolName = Exclude<ToolName, "retry" | "heal">;

export const REALM_TOOL_NAMES: readonly RealmToolName[] = Object.freeze(["exec", "run_code", "read", "write", "edit", "list", "status", "checkpoint_create", "checkpoint_restore", "checkpoint_list", "rollback", "skills_list", "skills_read", "lessons_search", "lessons_read", "kb_search"] as const);

// Built-in tools that only read (spike rule 1): none writes a workspace file or runs a command by its own
// description. read is also a Realm tool name and appears once in the allowlist.
export const READ_ONLY_HOST_TOOLS: readonly string[] = Object.freeze(["glob", "grep", "ask", "todo", "wait"]);

// Names the tool_call backstop lets pass in every mode: the Realm tools, the read-only built-ins, and retry.
// retry is the realm-retry command, not an Omp tool; Omp refuses a call to it as an unknown tool, so listing it
// only keeps the pass-through rule of P5-D6 unchanged.
export const PASS_THROUGH_HOST_TOOLS: readonly string[] = Object.freeze([
  ...REALM_TOOL_NAMES,
  ...READ_ONLY_HOST_TOOLS,
  "retry",
]);

// The names fail-closed mode keeps callable, computed from the names Omp reports (spike rule 1). Fail-closed removes every other
// built-in, and Omp then refuses a call to it before any hook runs. bash stays active on purpose: the tool_call guard refuses a
// model-issued bash with the catalogue code POLICY_DENIED. Removal alone would give Omp's native "Tool bash not found", which is
// not a Realm catalogue error. The guard is a backstop, not process containment: it sees only the calls that reach the hook, so
// fail-closed is a guard for bash, not a sandbox around it. web_search is left out: it reaches the network outside the realm's
// egress policy. Every other tool is removed, including tools another extension or an MCP server registers later.
const FAIL_CLOSED_KEEP: readonly string[] = Object.freeze([...READ_ONLY_HOST_TOOLS, ...REALM_TOOL_NAMES, "bash"]);

// Plugin tools stay callable in fail-closed mode (P107): every MCP tool (`mcp__<server>_<tool>`) plus the extra names the operator lists
// in REALM_OMP_ALLOW_TOOLS. A pattern is an exact tool name or a prefix ending in `*`. They run out of process, so the realm cannot
// contain them; the allowance is the operator's explicit choice, not containment. bash and the Realm tool names never match, so no
// pattern can reopen a host shell or a host write.
export const DEFAULT_PLUGIN_TOOL_PATTERNS: readonly string[] = Object.freeze(["mcp__*"]);

export function isPluginToolAllowed(name: string, patterns: readonly string[]): boolean {
  if (name === "bash" || REALM_TOOL_NAMES.some((tool) => tool === name)) {
    return false;
  }
  return patterns.some((pattern) => (pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern));
}

export function failClosedToolNames(registered: readonly string[], plugins: readonly string[] = DEFAULT_PLUGIN_TOOL_PATTERNS): string[] {
  return [...new Set(registered)].filter((name) => FAIL_CLOSED_KEEP.includes(name) || isPluginToolAllowed(name, plugins));
}

// Order-insensitive comparison of two tool name lists. A duplicate on either side is a difference.
export function sameToolNames(left: readonly string[], right: readonly string[]): boolean {
  const a = [...left].sort();
  const b = [...right].sort();
  return a.length === b.length && a.every((name, index) => name === b[index]);
}

// The name of the Realm write. Omp's built-in write shares it, and the Realm write replaces that built-in (spike S1), so the
// Realm write is the one Omp runs in every mode and state. The daemon decides each call (B1 to B3).
export const REALM_WRITE_NAME = "write";

// The name of the Realm rollback (Phase 91). Like the write, it is destructive-capable, so the plugin's
// tool_call guard treats it exactly like the write: never hidden in fail-closed mode, decided by the daemon.
export const REALM_ROLLBACK_NAME = "rollback";

// The name of the Realm edit (Phase 91). It shares the built-in edit's name, so the Realm edit replaces
// that built-in (spike S1); like the write, the guard lets the daemon decide every edit.
export const REALM_EDIT_NAME = "edit";

// The names of the Realm checkpoint create and restore (Phase 91). Both write Realm state (create
// reserves a snapshot; restore replaces the workspace tree) and both require a stopped sandbox in
// the checkpoint library, so like the write the plugin's tool_call guard never early-passes them:
// it reads the daemon status and lets the daemon decide. checkpoint_list is read-only and passes.
export const REALM_CHECKPOINT_CREATE_NAME = "checkpoint_create";

export const REALM_CHECKPOINT_RESTORE_NAME = "checkpoint_restore";

// The tool set the host should hold, and the tools this plugin removed and has not put back.
export interface HostToolPlan {
  // The active set the host should hold.
  readonly wanted: string[];
  // The tools this plugin removed and has not put back. A plan that gives one back leaves it out.
  readonly owed: string[];
}

// Plans the host tool set for a policy mode (OMPX-03, OMPX-04, P16 c and d). registered is every tool Omp reports, active the
// active set now, and owed the tools this plugin removed before. Fail-closed keeps the kept names that are still active, plus
// every registered Realm tool, so a built-in the user turned off stays off and the Realm tools always come back. Advisory keeps
// every tool Omp reports and gives back the owed tools Omp still registers. An owed tool Omp no longer registers is not waited
// on: it leaves the owed list.
export function planHostTools(
  mode: PolicyMode,
  registered: readonly string[],
  active: readonly string[],
  owed: readonly string[],
  plugins: readonly string[] = DEFAULT_PLUGIN_TOOL_PATTERNS,
): HostToolPlan {
  if (mode === "fail-closed") {
    const wanted = failClosedToolNames(registered, plugins).filter(
      (name) => active.includes(name) || REALM_TOOL_NAMES.some((tool) => tool === name),
    );
    const owedNow = unionOf(owed, active).filter((name) => registered.includes(name) && !wanted.includes(name));
    return { wanted, owed: owedNow };
  }
  const restorable = owed.filter((name) => registered.includes(name));
  return { wanted: unionOf(active, restorable), owed: [] };
}

function unionOf(left: readonly string[], right: readonly string[]): string[] {
  return [...new Set([...left, ...right])];
}

// ---- Definitions -------------------------------------------------------------

export type JsonSchema = Readonly<Record<string, unknown>>;

export type HostApproval = "read" | "write" | "exec";

// What a successful read reports besides its text. sha256 covers the whole file. bytes is the length of the content returned, and
// truncated says the daemon read stopped at maxBytes: it describes daemon read completeness only.
export interface ReadDetails {
  readonly outcome: "done";
  readonly tool: "read";
  readonly value: { readonly status: "found"; readonly sha256: string; readonly truncated: boolean; readonly bytes: number };
}

export interface HostToolResult {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  // A successful read reports its metadata here; every other outcome is reported whole.
  readonly details: ToolOutcome | ReadDetails;
  readonly isError: boolean;
}

// The shape pi.registerTool takes. The parameters are a raw JSON Schema object (accepted by Omp, spike S1b).
export interface HostToolDefinition {
  readonly name: RealmToolName;
  readonly label: string;
  readonly description: string;
  readonly parameters: JsonSchema;
  readonly loadMode: "essential";
  readonly approval: HostApproval;
  execute(toolCallId: string, params: unknown): Promise<HostToolResult>;
}

// Sends one frozen ToolCall to the daemon. It rejects with a RealmError; the tool turns that into a refusal.
export type DaemonCall = (call: ToolCall) => Promise<ToolOutcome>;

interface ToolSpec {
  readonly name: RealmToolName;
  readonly description: string;
  readonly approval: HostApproval;
  readonly parameters: JsonSchema;
  readonly toCall: (input: unknown) => ToolCall;
}

const WORKSPACE_PATH: JsonSchema = {
  type: "string",
  minLength: 1,
  description: "Workspace-relative path: no leading slash, no drive letter, no '..' segment.",
};

const KNOWLEDGE_NAME: JsonSchema = {
  type: "string",
  minLength: 1,
  maxLength: 128,
  pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$",
  description: "One basename-safe name: no path separator, no leading dot.",
};

const KNOWLEDGE_QUERY: JsonSchema = {
  type: "string",
  minLength: 1,
  maxLength: 256,
  description: "Literal text to find, matched case-insensitively.",
};

const SPECS: readonly ToolSpec[] = [
  {
    name: "exec",
    description:
      "Run a command in the realm sandbox. Pass argv (preferred), or {shell: true, script} when the policy sets shellEnabled to true; argv [\"sh\", \"-c\", script] runs a shell without that setting.",
    approval: "exec",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        argv: { type: "array", minItems: 1, items: { type: "string" }, description: "Program and arguments." },
        shell: { const: true, description: "Set true together with script for the shell form." },
        script: { type: "string", minLength: 1 },
      },
    },
    toCall: (input) => callOf("exec", input),
  },
  {
    name: "run_code",
    description:
      "Run code in the realm sandbox in TypeScript, Python, Rust, Elixir, PHP or C#. Give exactly one of code (an inline snippet) or path (a workspace file). The toolchains are baked into the sandbox image and run offline. Rust is compile-checked only: execution is unavailable in the noexec sandbox.",
    approval: "exec",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["language"],
      properties: {
        language: { type: "string", enum: ["typescript", "python", "rust", "elixir", "php", "csharp"] },
        code: { type: "string", minLength: 1, maxLength: 65536, description: "An inline snippet. Do not combine with path." },
        path: { ...WORKSPACE_PATH, maxLength: 4096, description: "Workspace-relative file to run: no leading slash, no drive letter, no '..' segment. Do not combine with code." },
        args: { type: "array", maxItems: 32, items: { type: "string", maxLength: 4096 }, description: "Arguments passed to the program." },
      },
    },
    toCall: (input) => callOf("run_code", input),
  },
  {
    name: "read",
    description: "Read a workspace file through the realm. maxBytes caps the bytes returned (1 to 1048576).",
    approval: "read",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["path", "maxBytes"],
      properties: {
        path: WORKSPACE_PATH,
        maxBytes: { type: "integer", minimum: 1, maximum: 1048576 },
      },
    },
    toCall: (input) => callOf("read", input),
  },
  {
    name: "write",
    description:
      "Write a workspace file through the realm. ifMatchSha256 (64 lowercase hex characters) makes the write conditional on the current content.",
    approval: "write",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["path", "content"],
      properties: {
        path: WORKSPACE_PATH,
        content: { type: "string" },
        ifMatchSha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
      },
    },
    toCall: (input) => callOf("write", input),
  },
  {
    name: "list",
    description: "List a workspace directory through the realm, to the given depth.",
    approval: "read",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["path", "depth"],
      properties: {
        path: WORKSPACE_PATH,
        depth: { type: "integer", minimum: 0 },
      },
    },
    toCall: (input) => callOf("list", input),
  },
  {
    name: "status",
    description: "Report the realm lifecycle state and the policy status.",
    approval: "read",
    parameters: { type: "object", additionalProperties: false, properties: {} },
    toCall: () => callOf("status", {}),
  },
  {
    name: "edit",
    description:
      "Edit a workspace file through the realm: replace the single occurrence of find with replace. ifMatchSha256 (64 lowercase hex characters) makes the edit conditional on the current content.",
    approval: "write",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["path", "find", "replace"],
      properties: {
        path: WORKSPACE_PATH,
        find: { type: "string", minLength: 1 },
        replace: { type: "string" },
        ifMatchSha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
      },
    },
    toCall: (input) => callOf("edit", input),
  },
  {
    name: "checkpoint_create",
    description: "Snapshot the workspace to a checkpoint id through the realm. Requires a stopped sandbox.",
    approval: "write",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$" },
      },
    },
    toCall: (input) => callOf("checkpoint_create", input),
  },
  {
    name: "checkpoint_restore",
    description: "Restore a checkpoint over the workspace through the realm. Requires a stopped sandbox.",
    approval: "write",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$" },
      },
    },
    toCall: (input) => callOf("checkpoint_restore", input),
  },
  {
    name: "checkpoint_list",
    description: "List the bound session's checkpoints through the realm.",
    approval: "read",
    parameters: { type: "object", additionalProperties: false, properties: {} },
    toCall: () => callOf("checkpoint_list", {}),
  },
  {
    name: "rollback",
    description:
      "Roll back earlier writes through the realm by reverse-order replay. Give exactly one of seq or correlationId; dryRun returns the plan and mutates nothing.",
    approval: "write",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        seq: { type: "integer", minimum: 0 },
        correlationId: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9_-]{1,64}$" },
        dryRun: { type: "boolean" },
      },
    },
    toCall: (input) => callOf("rollback", input),
  },
  {
    name: "skills_list",
    description: "List host-local skills through the realm, optionally filtered by a literal query over name and description.",
    approval: "read",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: KNOWLEDGE_QUERY,
      },
    },
    toCall: (input) => callOf("skills_list", input),
  },
  {
    name: "skills_read",
    description: "Read one host-local skill by name through the realm, capped at 64 KiB.",
    approval: "read",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["name"],
      properties: {
        name: KNOWLEDGE_NAME,
      },
    },
    toCall: (input) => callOf("skills_read", input),
  },
  {
    name: "lessons_search",
    description: "Search lessons through the realm for a literal query: the host-local lessons by default, or substrate memory with source \"substrate\".",
    approval: "read",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: KNOWLEDGE_QUERY,
        source: { type: "string", enum: ["local", "substrate"] },
      },
    },
    toCall: (input) => callOf("lessons_search", input),
  },
  {
    name: "lessons_read",
    description: "Read one host-local lesson by name through the realm, capped at 64 KiB.",
    approval: "read",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["name"],
      properties: {
        name: KNOWLEDGE_NAME,
      },
    },
    toCall: (input) => callOf("lessons_read", input),
  },
  {
    name: "kb_search",
    description: "Search the bound workspace's markdown files through the realm for a literal query.",
    approval: "read",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: KNOWLEDGE_QUERY,
      },
    },
    toCall: (input) => callOf("kb_search", input),
  },
];

// The sixteen Realm tools, bound to one daemon call. The plugin registers each with pi.registerTool.
export function realmToolDefinitions(call: DaemonCall): readonly HostToolDefinition[] {
  return SPECS.map((spec) => definitionOf(spec, call));
}

function definitionOf(spec: ToolSpec, call: DaemonCall): HostToolDefinition {
  return {
    name: spec.name,
    label: `Realm ${spec.name}`,
    description: spec.description,
    parameters: spec.parameters,
    loadMode: "essential",
    approval: spec.approval,
    async execute(_toolCallId: string, params: unknown): Promise<HostToolResult> {
      const outcome = await Promise.resolve()
        .then(() => call(spec.toCall(params)))
        .catch((error: unknown) => refusalOf(spec.name, error));
      return resultOf(outcome);
    },
  };
}

// The frozen ToolCall map: exactly one key, the tool name. The input crosses unchanged; the daemon validates it.
function callOf(name: RealmToolName, input: unknown): ToolCall {
  return { [name]: input } as ToolCall;
}

// A RealmError keeps its catalogue code. Anything else is a daemon that did not answer, which the status reads
// also report as REALM_NOT_ACTIVE.
function refusalOf(tool: ToolName, error: unknown): ToolOutcome {
  const refusal: RealmError = error instanceof RealmError ? error : makeRealmError("REALM_NOT_ACTIVE");
  const code: ErrorCode = refusal.code;
  return {
    outcome: "refused",
    tool,
    code,
    retryable: refusal.retryable,
    ...(refusal.causeCode === undefined ? {} : { causeCode: refusal.causeCode }),
  };
}

// The result Omp shows. A successful read returns its text, decoded from the file bytes, then a note with its truncation flag
// and digest. The metadata also stays in details.
// Every other outcome is returned as JSON text, with the outcome as details.
function resultOf(outcome: ToolOutcome): HostToolResult {
  if (outcome.outcome === "done" && outcome.tool === "read" && outcome.value.status === "found") {
    const { content, sha256, truncated } = outcome.value;
    const bytes = bytesOf(content);
    if (bytes === undefined) {
      return resultOf(refusalOf("read", makeRealmError("SCHEMA_INVALID")));
    }
    const details: ReadDetails = {
      outcome: "done",
      tool: "read",
      value: { status: "found", sha256, truncated, bytes: bytes.length },
    };
    const note = `[realm read] truncated=${String(truncated)} sha256=${sha256}`;
    return {
      content: [
        { type: "text", text: bytes.toString("utf8") },
        { type: "text", text: note },
      ],
      details,
      isError: false,
    };
  }
  return {
    content: [{ type: "text", text: JSON.stringify(outcome) }],
    details: outcome,
    isError: outcome.outcome === "refused",
  };
}

// The bytes of a successful read. In-process they are a Uint8Array. Across the daemon connection they arrive in Node's JSON
// form of a Buffer, { type: "Buffer", data: number[] }, which is rebuilt here. Any other shape, or a data array holding a value
// that is not a byte, is undefined, and the read is refused as SCHEMA_INVALID.
function bytesOf(content: unknown): Buffer | undefined {
  if (content instanceof Uint8Array) {
    return Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  }
  if (typeof content === "object" && content !== null && "type" in content && "data" in content) {
    const { type, data } = content;
    if (type === "Buffer" && Array.isArray(data) && data.every(isByte)) {
      return Buffer.from(data);
    }
  }
  return undefined;
}

function isByte(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 255;
}
