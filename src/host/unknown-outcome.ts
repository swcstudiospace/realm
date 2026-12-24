// Whether a failed daemon call leaves the effect of a tool call unknown: the request reached the daemon, its reply was
// lost, and the tool may have changed something. Such a call is reported as AUDIT_OUTCOME_UNKNOWN and is never offered
// as retryable. Shared by every host surface.

import { SentRequestError } from "../daemon/channel.js";

const MUTATING_TOOLS: readonly string[] = ["exec", "run_code", "write", "edit", "rollback", "heal", "checkpoint_create", "checkpoint_restore"];
const READ_ONLY_GIT_OPS: readonly unknown[] = ["status", "diff", "log", "branch_list"];

// An MCP-shape git call may carry stringified-JSON arguments (a shape forwardTool explicitly normalises), so unwrap
// a JSON string that decodes to an object before reading `op`.
function argsObject(args: unknown): unknown {
  if (typeof args !== "string") {
    return args;
  }
  try {
    const parsed: unknown = JSON.parse(args);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : args;
  } catch {
    return args;
  }
}

function isReadOnlyGit(args: unknown): boolean {
  const object = argsObject(args);
  return typeof object === "object" && object !== null && "op" in object && READ_ONLY_GIT_OPS.includes((object as { readonly op: unknown }).op);
}

function mutates(call: object): boolean {
  // (shape recognition only; normalisation lives in boot-driver forwardTool)
  const record = call as Record<string, unknown>;
  // The MCP params shape { name, arguments } reaches a host dispatcher unchanged from some surfaces, so it is
  // recognised beside the ToolCall map { exec: {...} }.
  if (typeof record["name"] === "string") {
    const name = record["name"];
    if (name === "git") {
      return !isReadOnlyGit(record["arguments"] ?? record["args"]);
    }
    return MUTATING_TOOLS.includes(name);
  }
  if ("git" in call) {
    return !isReadOnlyGit(record["git"]);
  }
  return MUTATING_TOOLS.some((tool) => tool in call);
}

export function isUnknownOutcome(call: unknown, error: unknown): boolean {
  return error instanceof SentRequestError && typeof call === "object" && call !== null && mutates(call);
}
