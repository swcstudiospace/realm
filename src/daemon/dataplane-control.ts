// The `dataplane` control method (opt-in): exec directives (CF-REALM-02), supervised services (CF-REALM-06) and the
// steps of a dispatch this daemon took for the swarm (CF-SWARM-09). The channel has checked the selection, the op and the
// guard members; this checks each op's members and answers through the session's runtime.

import { makeRealmError } from "../core/errors.js";
import type { DataplaneRequest } from "../knowledge/dataplane-runtime.js";
import type { RealmHandle } from "../realm/compose.js";
import { realmSandboxName } from "../runtime/openshell.js";
import { isRecord, type ControlId, type ControlReply } from "./channel.js";
import { isDaemonOp } from "./dataplane-ops.js";
import { refusalReply } from "./seams.js";
import type { SwarmReceiver } from "./swarm-receiver.js";

function text(params: Record<string, unknown>, name: string, max = 256): string {
  const value = params[name];
  if (typeof value !== "string" || value === "" || value.length > max) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return value;
}

function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return value;
}

function strings(value: unknown, min: number, max: number): string[] {
  if (!Array.isArray(value) || value.length < min || value.length > max || !value.every((entry) => typeof entry === "string" && entry !== "" && entry.length <= 4096)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return value as string[];
}

function requestOf(op: string, params: Record<string, unknown>): DataplaneRequest {
  switch (op) {
    case "exec-list":
    case "service-list":
      return { op };
    case "exec-pause":
    case "exec-resume":
    case "exec-stop":
      return { op, execId: text(params, "execId", 128), seq: integer(params["seq"], 1, Number.MAX_SAFE_INTEGER) };
    case "service-declare": {
      const name = text(params, "name", 64);
      if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      const { port, restartBudget, backoffSeconds } = params;
      return {
        op,
        name,
        argv: strings(params["argv"], 1, 64),
        port: port === undefined ? null : integer(port, 1, 65_535),
        ...(restartBudget === undefined ? {} : { restartBudget: integer(restartBudget, 0, 20) }),
        ...(backoffSeconds === undefined ? {} : { backoffSeconds: integer(backoffSeconds, 1, 300) }),
      };
    }
    case "service-stop":
      return { op, name: text(params, "name", 64) };
    default:
      throw makeRealmError("SCHEMA_INVALID");
  }
}

export interface DataplaneControlContext {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly handle: Pick<RealmHandle, "runtime">;
  // Present when the operator configured a swarm realm and its key.
  readonly swarm: SwarmReceiver | undefined;
  // Runs a fork, finish or export frame; absent without the data plane.
  readonly daemonOps?: (params: unknown) => Promise<unknown>;
}

export async function runDataplaneControl(id: ControlId, context: DataplaneControlContext, params: unknown): Promise<ControlReply> {
  try {
    // fork, finish (CF-REALM-11) and export (CF-REALM-12) are the daemon's own work on the session.
    if (isRecord(params) && isDaemonOp(params["op"])) {
      if (context.daemonOps === undefined) {
        throw makeRealmError("POLICY_DENIED");
      }
      return { id, result: await context.daemonOps(params) };
    }
    const { runtime } = context.handle;
    if (runtime === undefined || !isRecord(params)) {
      throw makeRealmError("POLICY_DENIED");
    }
    const op = text(params, "op", 32);
    if (!op.startsWith("swarm-")) {
      return { id, result: await runtime.control(requestOf(op, params)) };
    }
    const { swarm } = context;
    if (swarm === undefined) {
      throw makeRealmError("POLICY_DENIED");
    }
    const dispatchId = text(params, "dispatchId");
    const epoch = integer(params["epoch"], 1, Number.MAX_SAFE_INTEGER);
    if (op === "swarm-accept") {
      return { id, result: await swarm.accept(dispatchId, epoch) };
    }
    if (op === "swarm-bind") {
      // The dispatch runs in this session's sandbox.
      return { id, result: await swarm.bind(dispatchId, epoch, realmSandboxName(context.sessionId)) };
    }
    if (op === "swarm-return") {
      // A receiver acts only on the workspace it was offered: the one this session is bound to.
      const result = { workspace: context.workspaceRoot, summary: text(params, "summary", 4000), evidence: strings(params["evidence"], 1, 100) };
      return { id, result: await swarm.deliver(dispatchId, epoch, result) };
    }
    throw makeRealmError("SCHEMA_INVALID");
  } catch (error: unknown) {
    return refusalReply(id, error);
  }
}
