// The break-glass control methods (Realm 20, E20). The channel (src/daemon/channel.ts) has checked the selection; these
// handlers check the rest of each frame and answer through the BreakGlass service.
//
//   break-glass          { selection, op: "request", grant, reason, ttlSeconds } | { selection, op: "list" } |
//                        { selection, op: "status" } | { selection, op: "revoke", requestId }
//   break-glass-approve  { selection, requestId, ttlSeconds? }
//
// Approval is the owner's act and is reachable only here. The method has no capability mapping (nothing in
// src/capability/admit.ts names it, and no token capability covers it), it is not a dispatcher tool, and a frame that carries
// a `token` member is refused POLICY_DENIED before anything else is read, so a host that holds a capability token cannot use
// its token to approve. The control socket is user-only (directory 0700, socket 0600): the owner's `realm break-glass
// approve` is the one intended caller, and a process of the same user is the residual limit (docs/policy-reference.md).

import { isBreakGlassRequestId, parseTtlSeconds } from "../core/break-glass.js";
import { makeRealmError } from "../core/errors.js";
import { bindRoot } from "../fs/root.js";
import { sessionIdOfWorkspace } from "../session/paths.js";
import type { BreakGlass } from "./break-glass.js";
import { isRecord, type ControlId, type ControlReply, type ControlSelection } from "./channel.js";
import { refusalReply } from "./seams.js";

// The session a break-glass request is about. The workspace must exist and the session id must be the one its path derives (the
// rule every selection follows), but it need not lie under the policy's workspace roots: a path grant exists to let a workspace
// that lies outside them be bound, so the request cannot wait for a resolution that the grant itself would change.
export function breakGlassSessionOf(selection: ControlSelection): string {
  if (sessionIdOfWorkspace(bindRoot(selection.workspaceRoot).realPath) !== selection.sessionId) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return selection.sessionId;
}

function exactKeys(frame: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(frame);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(frame, key));
}

function requestIdOf(frame: Record<string, unknown>): string {
  const requestId = frame["requestId"];
  if (!isBreakGlassRequestId(requestId)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return requestId;
}

// Answers one break-glass request, list, status or revoke for the session. Every refusal is a catalogue code.
export function runBreakGlass(
  id: ControlId,
  service: Pick<BreakGlass, "request" | "revoke" | "list" | "status">,
  sessionId: string,
  params: unknown,
): ControlReply {
  try {
    if (!isRecord(params)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    switch (params["op"]) {
      case "request":
        if (!exactKeys(params, ["selection", "op", "grant", "reason", "ttlSeconds"])) {
          throw makeRealmError("SCHEMA_INVALID");
        }
        return { id, result: service.request(sessionId, { grant: params["grant"], reason: params["reason"], ttlSeconds: params["ttlSeconds"] }) };
      case "revoke":
        if (!exactKeys(params, ["selection", "op", "requestId"])) {
          throw makeRealmError("SCHEMA_INVALID");
        }
        return { id, result: service.revoke(sessionId, requestIdOf(params)) };
      case "list":
        if (!exactKeys(params, ["selection", "op"])) {
          throw makeRealmError("SCHEMA_INVALID");
        }
        return { id, result: { records: service.list(sessionId) } };
      case "status":
        if (!exactKeys(params, ["selection", "op"])) {
          throw makeRealmError("SCHEMA_INVALID");
        }
        return { id, result: service.status(sessionId) };
      default:
        throw makeRealmError("SCHEMA_INVALID");
    }
  } catch (error: unknown) {
    return refusalReply(id, error);
  }
}

// Approves one pending request, optionally with the lifetime the owner chooses (capped at the policy's maxTtlSeconds). A
// frame that carries a capability token is refused with POLICY_DENIED before any other check.
export function runBreakGlassApprove(
  id: ControlId,
  service: Pick<BreakGlass, "approve">,
  sessionId: string,
  params: unknown,
): ControlReply {
  try {
    if (!isRecord(params)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    if (Object.hasOwn(params, "token")) {
      throw makeRealmError("POLICY_DENIED");
    }
    const withTtl = exactKeys(params, ["selection", "requestId", "ttlSeconds"]);
    if (!withTtl && !exactKeys(params, ["selection", "requestId"])) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const ttlSeconds = withTtl ? parseTtlSeconds(params["ttlSeconds"]) : undefined;
    return { id, result: service.approve(sessionId, requestIdOf(params), ttlSeconds) };
  } catch (error: unknown) {
    return refusalReply(id, error);
  }
}
