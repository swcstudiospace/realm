// Realm tools for Omp (OMPX-02; docs/integration/omp.md, Enforcement spike). Each tool hands its input
// to the daemon client as one frozen ToolCall (src/contract/validate.ts, tools.schema.json). The daemon
// validates the input, takes the lock, writes the audit lines and applies the state gate, so none of that
// is repeated here. The Omp parameter schemas are hints for the model; the daemon schema is the authority.
//
// Names. The sixteen names are the frozen ToolCall keys a model needs (retry and heal stay command-only), except that the Realm
// edit is registered as realm_edit. Omp gives an extension tool that shares a built-in's name the built-in's place (spike S1), so
// the Realm read and write replace the built-ins of the same name and hand a call to them (ctx.invokeTool) whenever the realm is
// not to decide it. Native edit takes a different input, so the Realm edit does not take its name. A seventeenth tool, bash, runs
// a shell command in the realm through exec. There is no glob tool, and retry and heal are commands, not tools.

import type { PolicyMode, ToolCall, ToolName } from "../contract/validate.js";
import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import type { ToolOutcome } from "../tools/dispatch.js";

// The frozen ToolCall key a Realm tool sends.
type RealmCallName = Exclude<ToolName, "retry" | "heal">;

// The name Omp knows a Realm tool by.
export type RealmToolName = Exclude<RealmCallName, "edit"> | "realm_edit";

export const REALM_TOOL_NAMES: readonly RealmToolName[] = Object.freeze(["exec", "run_code", "read", "write", "realm_edit", "list", "status", "checkpoint_create", "checkpoint_restore", "checkpoint_list", "rollback", "skills_list", "skills_read", "lessons_search", "lessons_read", "kb_search"] as const);

// The Realm bash. It takes the built-in's name, so Omp keeps routing tool command lines (mounted MCP tools) to the native
// bash, and every other command runs in the realm.
export const REALM_BASH_NAME = "bash";

// Built-in tools that only read (spike rule 1): none writes a workspace file or runs a command by its own
// description. read is also a Realm tool name and appears once in the allowlist.
export const READ_ONLY_HOST_TOOLS: readonly string[] = Object.freeze(["glob", "grep", "ask", "todo", "wait"]);

// Built-ins that drive the agent itself and write no file: yield returns a subagent's result, and task starts a subagent, which
// loads this extension and meets the same guard.
const AGENT_CONTROL_HOST_TOOLS: readonly string[] = Object.freeze(["yield", "task"]);

// Names the tool_call backstop lets pass in every mode: the Realm tools, the read-only and agent-control built-ins, and retry.
// retry is the realm-retry command, not an Omp tool; Omp refuses a call to it as an unknown tool, so listing it
// only keeps the pass-through rule of P5-D6 unchanged.
export const PASS_THROUGH_HOST_TOOLS: readonly string[] = Object.freeze([
  ...REALM_TOOL_NAMES,
  ...READ_ONLY_HOST_TOOLS,
  ...AGENT_CONTROL_HOST_TOOLS,
  "retry",
]);

// The names fail-closed mode keeps callable, computed from the names Omp reports (spike rule 1). Fail-closed removes every other
// built-in, and Omp then refuses a call to it before any hook runs. bash is the Realm bash, which runs in the realm. web_search is
// left out: it reaches the network outside the realm's egress policy. Every other tool is removed, including tools another
// extension or an MCP server registers later.
const FAIL_CLOSED_KEEP: readonly string[] = Object.freeze([...READ_ONLY_HOST_TOOLS, ...AGENT_CONTROL_HOST_TOOLS, ...REALM_TOOL_NAMES, REALM_BASH_NAME]);

// Realm tools that register inactive (Omp's defaultInactive), so a session that was given no way to change anything is not handed
// one. Each is switched on only while the session holds one of the named built-ins, or this plugin removed it. The Realm read,
// write and bash are not listed: they take a built-in's name, so Omp adds them to every session; write and bash refuse at
// execute time in a session that was not given that built-in.
const GATED_REALM_TOOLS: ReadonlyMap<string, readonly string[]> = new Map([
  ["realm_edit", ["edit"]],
  ["exec", ["eval", "edit"]],
  ["run_code", ["eval", "edit"]],
  ["rollback", ["edit"]],
  ["checkpoint_create", ["edit"]],
  ["checkpoint_restore", ["edit"]],
]);

// Plugin tools stay callable in fail-closed mode (P107): every MCP tool (`mcp__<server>_<tool>`) plus the extra names the operator lists
// in REALM_OMP_ALLOW_TOOLS; REALM_OMP_MCP_TOOLS=listed drops the `mcp__*` default, so only the listed names stay. A pattern is an
// exact tool name or a prefix ending in `*`. They run out of process, so the realm cannot contain them; the allowance is the
// operator's explicit choice, not containment. bash, edit and the Realm tool names never match, so no pattern can reopen a host
// shell or a host write.
export const DEFAULT_PLUGIN_TOOL_PATTERNS: readonly string[] = Object.freeze(["mcp__*"]);

export function isPluginToolAllowed(name: string, patterns: readonly string[]): boolean {
  if (name === REALM_BASH_NAME || name === "edit" || REALM_TOOL_NAMES.some((tool) => tool === name)) {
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

// The name of the Realm edit (Phase 91). It does not take the built-in edit's name, so sandbox-off gives the native edit with
// its own input; like the write, the guard lets the daemon decide every realm_edit.
export const REALM_EDIT_NAME = "realm_edit";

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

// What a host tool set is planned for: a policy mode, a session start before the mode is known, or sandbox-off.
export type HostPlanMode = PolicyMode | "start" | "off";

// Plans the host tool set (OMPX-03, OMPX-04, P16 c and d). registered is every tool Omp reports, active the active set now, and
// owed the tools this plugin removed before. Fail-closed keeps the kept names that are still active, plus every registered Realm
// tool the session is entitled to (GATED_REALM_TOOLS), so a built-in the user turned off stays off and the Realm tools always
// come back. Advisory keeps every tool Omp reports, adds the entitled Realm tools and gives back the owed tools Omp still
// registers. start only adds the entitled Realm tools. off gives back the owed tools and drops the gated Realm tools, leaving the
// native set. An owed tool Omp no longer registers is not waited on: it leaves the owed list.
export function planHostTools(
  mode: HostPlanMode,
  registered: readonly string[],
  active: readonly string[],
  owed: readonly string[],
  plugins: readonly string[] = DEFAULT_PLUGIN_TOOL_PATTERNS,
): HostToolPlan {
  const held = unionOf(active, owed);
  // A gated Realm tool needs a gating built-in the session holds (active, or removed by this plugin). Omp registers only the
  // built-ins an agent's tool list names, so an unregistered gate entitles nothing: a read-only agent has no edit or eval at all.
  const entitled = (name: string): boolean => GATED_REALM_TOOLS.get(name)?.some((builtin) => held.includes(builtin)) ?? true;
  if (mode === "fail-closed") {
    const wanted = failClosedToolNames(registered, plugins).filter(
      (name) => entitled(name) && (active.includes(name) || REALM_TOOL_NAMES.some((tool) => tool === name)),
    );
    const owedNow = unionOf(owed, active).filter((name) => registered.includes(name) && !wanted.includes(name));
    return { wanted, owed: owedNow };
  }
  const gated = registered.filter((name) => GATED_REALM_TOOLS.has(name) && entitled(name));
  if (mode === "start") {
    return { wanted: unionOf(active.filter((name) => entitled(name)), gated), owed: [...owed] };
  }
  const restored = unionOf(active, owed.filter((name) => registered.includes(name))).filter((name) => entitled(name));
  if (mode === "off") {
    return { wanted: restored.filter((name) => !GATED_REALM_TOOLS.has(name)), owed: [] };
  }
  return { wanted: unionOf(restored, gated), owed: [] };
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

// What Omp hands execute. invokeTool runs the native built-in that the tool's name replaces; it is absent for a name that is
// no built-in. Its result is the native tool's own, returned to Omp untouched.
export interface HostToolContext {
  readonly invokeTool?: (params: unknown) => Promise<HostToolResult>;
}

// Who decides a call of a Realm tool that replaces a built-in: the realm, or (off, and advisory for bash) the built-in.
export type HostPosture = "sandboxed" | "advisory" | "off";

// The shape pi.registerTool takes. The parameters are a raw JSON Schema object (accepted by Omp, spike S1b).
export interface HostToolDefinition {
  readonly name: RealmToolName | typeof REALM_BASH_NAME;
  readonly label: string;
  readonly description: string;
  readonly parameters: JsonSchema;
  readonly loadMode: "essential";
  readonly approval: HostApproval;
  // Present, and true, for the gated Realm tools: Omp leaves them out of a session until the plan switches them on.
  readonly defaultInactive?: true;
  execute(toolCallId: string, params: unknown, signal?: unknown, onUpdate?: unknown, context?: HostToolContext): Promise<HostToolResult>;
}

// Sends one frozen ToolCall to the daemon. It rejects with a RealmError; the tool turns that into a refusal.
export type DaemonCall = (call: ToolCall) => Promise<ToolOutcome>;

interface ToolSpec {
  readonly name: RealmCallName;
  // The name Omp registers, when it is not the call's.
  readonly hostName?: HostToolDefinition["name"];
  readonly description: string;
  readonly approval: HostApproval;
  readonly parameters: JsonSchema;
  readonly toCall: (input: unknown) => ToolCall;
  // The input for the native built-in when this call is the built-in's to run, else undefined.
  readonly toNative?: (input: unknown, posture: HostPosture) => unknown;
}

// URLs the Omp harness resolves itself. None names a workspace file or reaches the network, so the native read serves them.
const HARNESS_URL = /^(?:agent|artifact|history|local|memory|omp|proc|rule|session|skill):\/\//;

// Omp's read splits a ";" list into separate reads, which may name host paths or web URLs (`local://;/etc/passwd`), so every
// entry must be a harness URL.
function isHarnessRead(path: string): boolean {
  return path.split(";").every((entry) => HARNESS_URL.test(entry.trim()));
}

// One member of a tool input the daemon has not validated yet.
function memberOf(input: unknown, key: string): unknown {
  return typeof input === "object" && input !== null ? (input as Readonly<Record<string, unknown>>)[key] : undefined;
}

// Where the sandbox mounts the workspace (HARDENING_PROFILE.workspaceDestination), so a path copied from a Realm bash works too.
const SANDBOX_WORKSPACE = "/workspace";

// An input whose absolute `path` inside the workspace, on the host or in the sandbox, is made workspace-relative. Models often
// pass absolute paths; every other input, a path outside the workspace included, goes to the daemon unchanged.
function inWorkspace(input: unknown, root: string | null): unknown {
  const path = memberOf(input, "path");
  if (typeof path !== "string" || root === null) {
    return input;
  }
  const host = root.replace(/\/+$/, "");
  // The mount alias only when it cannot name another host file: not when the session runs at "/" or under /workspace itself.
  const aliased = host !== "" && !`${host}/`.startsWith(`${SANDBOX_WORKSPACE}/`);
  const base = (aliased ? [host, SANDBOX_WORKSPACE] : [host]).find((entry) => path === entry || path.startsWith(`${entry}/`));
  return base === undefined ? input : { ...(input as Readonly<Record<string, unknown>>), path: path.slice(base.length + 1) || "." };
}

const WORKSPACE_PATH: JsonSchema = {
  type: "string",
  minLength: 1,
  description: "Path inside the workspace, relative to it or absolute: no drive letter, no '..' segment.",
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
        path: { ...WORKSPACE_PATH, maxLength: 4096, description: "File to run, inside the workspace (relative or absolute): no '..' segment. Do not combine with code." },
        args: { type: "array", maxItems: 32, items: { type: "string", maxLength: 4096 }, description: "Arguments passed to the program." },
      },
    },
    toCall: (input) => callOf("run_code", input),
  },
  {
    name: "read",
    description:
      "Read a workspace file through the realm. maxBytes caps the bytes returned (1 to 1048576). Harness URLs such as skill://, agent://, local:// and artifact://, and every path while the sandbox is off, are read by Omp's native read.",
    approval: "read",
    toNative: (input, posture) => {
      const path = memberOf(input, "path");
      return posture === "off" || (typeof path === "string" && isHarnessRead(path)) ? { path } : undefined;
    },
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
      "Write a workspace file through the realm. ifMatchSha256 (64 lowercase hex characters) makes the write conditional on the current content. While the sandbox is off, Omp's native write runs instead and ifMatchSha256 is refused.",
    approval: "write",
    toNative: (input, posture) => {
      if (posture !== "off") {
        return undefined;
      }
      // The native write cannot honour the condition, so a conditional write is never turned into an unconditional one.
      if (memberOf(input, "ifMatchSha256") !== undefined) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      return { path: memberOf(input, "path"), content: memberOf(input, "content") };
    },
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
    hostName: "realm_edit",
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
  {
    name: "exec",
    hostName: REALM_BASH_NAME,
    description:
      "Run a bash command line in the realm sandbox. Lines that only run mounted tool commands are served by Omp itself. Under advisory policy, and while the sandbox is off, Omp's native bash runs instead.",
    approval: "exec",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["command"],
      properties: {
        command: { type: "string", minLength: 1 },
      },
    },
    toCall: (input) => {
      const command = memberOf(input, "command");
      // Anything but a command string goes on unchanged for the daemon to refuse.
      return callOf("exec", typeof command === "string" ? { argv: ["bash", "-c", command] } : input);
    },
    toNative: (input, posture) => (posture === "sandboxed" ? undefined : { command: memberOf(input, "command") }),
  },
];

// The Realm tools, bound to one daemon call. The plugin registers each with pi.registerTool. posture says, at the time of a
// call, whether a tool that replaces a built-in hands it to that built-in.
export function realmToolDefinitions(
  call: DaemonCall,
  posture: Posture = () => "sandboxed",
  workspaceRoot: () => string | null = () => null,
): readonly HostToolDefinition[] {
  return SPECS.map((spec) => definitionOf(spec, call, posture, workspaceRoot));
}

// advisoryMatters is true for the one tool (bash) that advisory hands to the built-in, so only its calls pay for confirming it.
type Posture = (advisoryMatters: boolean) => HostPosture | Promise<HostPosture>;

function definitionOf(spec: ToolSpec, call: DaemonCall, posture: Posture, workspaceRoot: () => string | null): HostToolDefinition {
  const name = spec.hostName ?? (spec.name as HostToolDefinition["name"]);
  return {
    name,
    label: `Realm ${name}`,
    description: spec.description,
    parameters: spec.parameters,
    loadMode: "essential",
    approval: spec.approval,
    ...(GATED_REALM_TOOLS.has(name) ? { defaultInactive: true as const } : {}),
    async execute(_toolCallId, params, _signal, _onUpdate, context): Promise<HostToolResult> {
      const invokeNative = context?.invokeTool;
      // Omp builds only the built-ins a session's tool list names, but adds this replacement to every session. A write or bash
      // with no built-in behind it is one the session was never given (a read-only subagent), so it changes nothing.
      if (context !== undefined && invokeNative === undefined && (name === REALM_WRITE_NAME || name === REALM_BASH_NAME)) {
        return resultOf(refusalOf(spec.name, makeRealmError("POLICY_DENIED")));
      }
      let native: unknown;
      try {
        native = invokeNative === undefined ? undefined : spec.toNative?.(params, await posture(name === REALM_BASH_NAME));
      } catch (error: unknown) {
        return resultOf(refusalOf(spec.name, error));
      }
      // The native tool's own failure is Omp's to report, so it is never turned into a realm refusal.
      if (invokeNative !== undefined && native !== undefined) {
        return invokeNative(native);
      }
      const outcome = await Promise.resolve()
        .then(() => call(spec.toCall(inWorkspace(params, workspaceRoot()))))
        .catch((error: unknown) => refusalOf(spec.name, error));
      return resultOf(outcome);
    },
  };
}

// The frozen ToolCall map: exactly one key, the tool name. The input crosses unchanged; the daemon validates it.
function callOf(name: RealmCallName, input: unknown): ToolCall {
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
