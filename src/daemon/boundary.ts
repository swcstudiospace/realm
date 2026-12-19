// The phase-boundary snapshot over the control channel (Realm 20 E2). The daemon side runs the boundary service of the
// checkpoint library (src/session/checkpoint-lineage.ts) for a selected project; the client side is the one request a
// caller makes. The method is project-addressed like rollback and is a control-channel method, not a tool: the control
// socket is user-only, and the tool contract stays frozen.
//
// The sandbox constraint of the checkpoint library holds: the daemon proves the session stopped from its own controller
// (a project it has no session for is stopped), and a running one is refused with the library's code. Nothing here stops
// or starts a sandbox.

import { makeRealmError, type ErrorCode } from "../core/errors.js";
import type { Logger } from "../observe/logger.js";
import { type QuotaInput, resolveQuotaLimits } from "../quotas/quotas.js";
import { type BoundaryResult, takeBoundarySnapshot } from "../session/checkpoint-lineage.js";
import { readWorkspaceEntry, workspaceEntryOf } from "../session/workspace-registry.js";
import {
  CONTROL_TIMEOUT_MS,
  isRecord,
  parseControlSelection,
  sendRequest,
  type BoundaryParams,
  type ControlReply,
  type ControlSelection,
} from "./channel.js";
import type { ResolvedSelection } from "./sessions.js";

export interface BoundaryDaemonDeps {
  readonly stateDir: string;
  // The operator's quota keys (the runtime config), so a boundary snapshot is held to the caps a CLI create is.
  readonly quota: QuotaInput;
  readonly logger: Logger;
}

// Runs one boundary snapshot for the resolved project. A project the daemon holds no session for is stopped; one it holds
// is stopped only in the unbound state (the proof the CLI checkpoint and the dispatcher's checkpoint tools use).
export async function runSnapshotBoundary(
  deps: BoundaryDaemonDeps,
  resolved: ResolvedSelection,
  boundary: BoundaryParams | undefined,
): Promise<BoundaryResult> {
  if (boundary === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const { entry } = resolved;
  const result = await takeBoundarySnapshot({
    entry: readWorkspaceEntry(deps.stateDir, resolved.sessionId) ?? workspaceEntryOf(resolved.pinned, resolved.sessionId),
    stateRoot: deps.stateDir,
    sandboxRunning: () => entry !== null && entry.handle.controller.snapshot().state !== "unbound",
    quota: resolveQuotaLimits(deps.quota),
    phase: boundary.phase,
    ...(boundary.label === undefined ? {} : { label: boundary.label }),
    ...(boundary.receiptDigest === undefined ? {} : { receiptDigest: boundary.receiptDigest }),
  });
  deps.logger.info("checkpoint.boundary", {
    sessionId: resolved.sessionId,
    phase: result.phase,
    reused: result.reused,
    seq: result.seq,
  });
  return result;
}

const BOUNDARY_RESULT_KEYS: readonly string[] = [
  "checkpointId",
  "nodeId",
  "phase",
  "label",
  "parents",
  "contentDigest",
  "receiptDigest",
  "seq",
  "hash",
  "reused",
  "warnings",
];
const SHA256_HEX = /^[0-9a-f]{64}$/;

// The reply is checked field by field: a daemon that answers with another shape is SCHEMA_INVALID.
function isBoundaryResult(value: unknown): value is BoundaryResult {
  if (!isRecord(value) || !Object.keys(value).every((key) => BOUNDARY_RESULT_KEYS.includes(key))) {
    return false;
  }
  const { checkpointId, nodeId, phase, label, parents, contentDigest, receiptDigest, seq, hash, reused, warnings } = value;
  return (
    typeof checkpointId === "string" &&
    typeof nodeId === "string" &&
    typeof phase === "string" &&
    (label === undefined || typeof label === "string") &&
    Array.isArray(parents) &&
    parents.every((parent: unknown) => typeof parent === "string") &&
    typeof contentDigest === "string" &&
    SHA256_HEX.test(contentDigest) &&
    (receiptDigest === undefined || (typeof receiptDigest === "string" && SHA256_HEX.test(receiptDigest))) &&
    typeof seq === "number" &&
    Number.isInteger(seq) &&
    typeof hash === "string" &&
    SHA256_HEX.test(hash) &&
    typeof reused === "boolean" &&
    Array.isArray(warnings) &&
    warnings.every((warning: unknown) => typeof warning === "string")
  );
}

// Asks the daemon at the socket for the boundary snapshot of the selected project. A daemon that is not there rejects with
// DaemonAbsentError (channel.ts), so a caller can fall back to the in-process service. Any refusal is a catalogue error.
export async function requestBoundarySnapshot(
  socketPath: string,
  selection: ControlSelection,
  boundary: BoundaryParams,
): Promise<BoundaryResult> {
  const params = { selection: { workspaceRoot: selection.workspaceRoot, sessionId: selection.sessionId }, ...boundary };
  parseControlSelection("snapshot-boundary", params);
  const reply: ControlReply = await sendRequest(
    socketPath,
    { id: 1, method: "snapshot-boundary", params },
    { timeoutMs: CONTROL_TIMEOUT_MS["snapshot-boundary"] },
  );
  if (reply.error !== undefined) {
    const code: ErrorCode = reply.error.code;
    throw makeRealmError(code, reply.error.causeCode);
  }
  if (!isBoundaryResult(reply.result)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return reply.result;
}
