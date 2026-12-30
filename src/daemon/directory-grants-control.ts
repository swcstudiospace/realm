// The directory-grant control methods (Realm for AI Surfaces). The channel
// (src/daemon/channel.ts) has checked the selection; these handlers check the rest of each
// frame and answer through the DirectoryGrants service.
//
//   directory-grants        { selection, op: "list" } | { selection, op: "status" }
//   directory-grants-admin  { selection, op: "add", path, reason, scope?, standing?, ttlSeconds? } |
//                           { selection, op: "revoke", grantId }, each with ownerKey
//
// Reads and changes are separate methods on purpose. list and status widen nothing, so
// they ride the ordinary read method. add and revoke are the owner's acts and are reachable
// only through the admin method: it has no capability mapping (nothing in
// src/capability/admit.ts names it, and no token capability covers it), it is not a
// dispatcher tool, and a frame that carries a `token` member is refused POLICY_DENIED
// before anything else is read, so a host that holds a capability token cannot use its
// token to grant. The control socket is user-only (directory 0700, socket 0600), so the socket
// alone proves nothing against another process of the same user: the admin method also
// requires the owner key from the state directory (POLICY_DENIED without it), which only
// `realm grant-dir` sends, after its terminal check. The key is not secret from a same-user
// process, a confined muse-ssh session included (its write-deny rules grant read-only "/").
// Such a session can dial the daemon socket only when the policy sets
// allowUnrestrictedUnixSockets, and then the service refuses every add, and a revoke
// that does not name a proof file made in the state directory. An unconfined process
// of the same user is the residual limit.

import { isDirectoryGrantId } from "../core/directory-grants.js";
import { makeRealmError } from "../core/errors.js";
import { bindRoot } from "../fs/root.js";
import { sessionIdOfWorkspace } from "../session/paths.js";
import { isRecord, type ControlId, type ControlReply, type ControlSelection } from "./channel.js";
import type { DirectoryGrants, GrantLifetimeInput } from "./directory-grants.js";
import { refusalReply } from "./seams.js";

// The session a directory grant is about, and its canonical workspace root. The workspace
// must exist and the session id must be the one its path derives (the rule every selection
// follows), but it need not lie under the policy's workspace roots: a grant exists to widen
// what a session may reach, so the grant cannot wait for a resolution the grant itself
// would change (the break-glass selection rule).
export function directoryGrantsSessionOf(selection: ControlSelection): { readonly sessionId: string; readonly workspaceRoot: string } {
  const workspaceRoot = bindRoot(selection.workspaceRoot).realPath;
  if (sessionIdOfWorkspace(workspaceRoot) !== selection.sessionId) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return { sessionId: selection.sessionId, workspaceRoot };
}

function exactKeys(frame: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(frame);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(frame, key));
}

function keysWithin(frame: Record<string, unknown>, required: readonly string[], optional: readonly string[]): boolean {
  const own = Object.keys(frame);
  return required.every((key) => Object.hasOwn(frame, key)) && own.every((key) => required.includes(key) || optional.includes(key));
}

function grantIdOf(frame: Record<string, unknown>): string {
  const grantId = frame["grantId"];
  if (!isDirectoryGrantId(grantId)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return grantId;
}

function lifetimeOf(frame: Record<string, unknown>): GrantLifetimeInput {
  const standing = frame["standing"];
  const ttlSeconds = frame["ttlSeconds"];
  if (standing !== undefined && standing !== true) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (standing === true && ttlSeconds !== undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (standing === true) {
    return { kind: "standing" };
  }
  if (ttlSeconds !== undefined) {
    if (typeof ttlSeconds !== "number") {
      throw makeRealmError("SCHEMA_INVALID");
    }
    return { kind: "ttl", ttlSeconds };
  }
  return { kind: "session" };
}

// Answers one directory-grant list or status for the session. Every refusal is a catalogue code.
export function runDirectoryGrants(
  id: ControlId,
  service: Pick<DirectoryGrants, "list" | "status">,
  sessionId: string,
  params: unknown,
): ControlReply {
  try {
    if (!isRecord(params)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    switch (params["op"]) {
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

// Grants or revokes one directory for the session: the owner's acts. A frame that carries a
// capability token is refused with POLICY_DENIED before any other check.
export function runDirectoryGrantsAdmin(
  id: ControlId,
  service: Pick<DirectoryGrants, "add" | "revoke" | "isOwnerKey">,
  target: { readonly sessionId: string; readonly workspaceRoot: string },
  params: unknown,
): ControlReply {
  try {
    if (!isRecord(params)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    if (Object.hasOwn(params, "token")) {
      throw makeRealmError("POLICY_DENIED");
    }
    if (!service.isOwnerKey(params["ownerKey"])) {
      throw makeRealmError("POLICY_DENIED");
    }
    switch (params["op"]) {
      case "add": {
        if (!keysWithin(params, ["selection", "op", "ownerKey", "path", "reason"], ["scope", "standing", "ttlSeconds"])) {
          throw makeRealmError("SCHEMA_INVALID");
        }
        const result = service.add(target.sessionId, target.workspaceRoot, {
          path: params["path"],
          reason: params["reason"],
          ...(params["scope"] === undefined ? {} : { scope: params["scope"] }),
          lifetime: lifetimeOf(params),
        });
        return { id, result };
      }
      case "revoke":
        if (!keysWithin(params, ["selection", "op", "ownerKey", "grantId"], ["proof"])) {
          throw makeRealmError("SCHEMA_INVALID");
        }
        return { id, result: service.revoke(target.sessionId, grantIdOf(params), params["proof"]) };
      default:
        throw makeRealmError("SCHEMA_INVALID");
    }
  } catch (error: unknown) {
    return refusalReply(id, error);
  }
}
