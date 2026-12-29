// What a failed daemon call means, shared by every host surface.
//
// isUnknownOutcome: whether the effect of a tool call is unknown: the request reached the daemon, its reply was lost, and
// the tool may have changed something. Such a call is reported as AUDIT_OUTCOME_UNKNOWN and is never offered as retryable.
//
// isCallLinkLost: whether the failure means the link is lost. TOOL_TIMEOUT counts only when no reply arrived: a daemon that
// answers TOOL_TIMEOUT (a run over its deadline) is healthy. A timeout before delivery is left to the status poll.

import { SentRequestError } from "../daemon/channel.js";
import { isLinkLostCode } from "./boot.js";

const MUTATING_TOOLS: readonly string[] = ["exec", "run_code", "write", "edit", "rollback", "heal", "checkpoint_create", "checkpoint_restore"];
const READ_ONLY_GIT_OPS: readonly unknown[] = ["status", "diff", "log", "branch_list"];

function mutates(call: object): boolean {
  if ("git" in call) {
    const args = call.git;
    return !(typeof args === "object" && args !== null && "op" in args && READ_ONLY_GIT_OPS.includes(args.op));
  }
  return MUTATING_TOOLS.some((tool) => tool in call);
}

export function isCallLinkLost(code: string, error: unknown): boolean {
  return isLinkLostCode(code) && (code !== "TOOL_TIMEOUT" || error instanceof SentRequestError);
}

export function isUnknownOutcome(call: unknown, error: unknown): boolean {
  return error instanceof SentRequestError && typeof call === "object" && call !== null && mutates(call);
}
