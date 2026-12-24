// Whether a failed daemon call leaves the effect of a tool call unknown: the request reached the daemon, its reply was
// lost, and the tool may have changed something. Such a call is reported as AUDIT_OUTCOME_UNKNOWN and is never offered
// as retryable. Shared by every host surface.

import { SentRequestError } from "../daemon/channel.js";

const MUTATING_TOOLS: readonly string[] = ["exec", "run_code", "write", "edit", "rollback", "heal", "checkpoint_create", "checkpoint_restore"];
const READ_ONLY_GIT_OPS: readonly unknown[] = ["status", "diff", "log", "branch_list"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function callMutates(call: unknown): boolean {
  return isRecord(call) && mutates(call);
}

function mutates(call: Record<string, unknown>): boolean {
  const keys = Object.keys(call);
  // A zero-key call never reached dispatch as any tool, so it is not mutating: its schema error stays
  // visible and a corrected retry stays legitimate. Any other malformed shape (more than one key) fails
  // closed as mutating rather than letting one key (a read-only git op beside an exec) speak for the call.
  if (keys.length === 0) {
    return false;
  }
  if (keys.length !== 1) {
    return true;
  }
  if (keys.includes("git")) {
    const args = call["git"];
    return !(isRecord(args) && Object.keys(args).includes("op") && READ_ONLY_GIT_OPS.includes(args["op"]));
  }
  return MUTATING_TOOLS.some((tool) => keys.includes(tool));
}

export function isUnknownOutcome(call: unknown, error: unknown): boolean {
  return error instanceof SentRequestError && isRecord(call) && mutates(call);
}
