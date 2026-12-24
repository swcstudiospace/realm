// The session-budgets control method (Realm 20, E15, FF-H-4): a loop reads or tightens the budgets of its own session from
// the control surface. The channel has checked the frame's selection; this module checks the rest of it (an optional `budgets`
// object of runtime dimensions) and answers through the session's budget gate.
//
//   { selection }                  reads the budgets in force.
//   { selection, budgets: {...} }  tightens them. A value above the one in force is refused BUDGET_EXCEEDED (a loop can only
//                                  narrow what the policy and its own earlier request granted), a value out of the dimension's
//                                  range is SCHEMA_INVALID, and so is a key that is not a runtime dimension.
//
// Only diskMb, execWallMs and writeBytesPerMin are accepted: cpu, memoryMb and pids are container limits fixed when the sandbox is
// created, so a request for them could not be honoured and is refused rather than recorded. A tightening lasts as long as the
// session's handle in this daemon (it is not written to the policy file and does not survive a daemon restart). It is audited.

import { appendAudit } from "../audit/log.js";
import type { BudgetDimension, SessionBudgets } from "../core/budgets.js";
import { makeRealmError } from "../core/errors.js";
import { newCorrelationId } from "../observe/ids.js";
import type { RealmHandle } from "../realm/compose.js";
import { isRecord, type ControlId, type ControlReply } from "./channel.js";
import { refusalReply } from "./seams.js";

// The dimensions a session can tighten while it runs.
const RUNTIME_DIMENSIONS: readonly BudgetDimension[] = ["diskMb", "execWallMs", "writeBytesPerMin"];

// The `budgets` member of a frame as the session budgets it asks for, or undefined when the frame carries none.
function requestedBudgets(params: unknown): SessionBudgets | undefined {
  const members = isRecord(params) ? params["budgets"] : undefined;
  if (members === undefined) {
    return undefined;
  }
  if (!isRecord(members)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const asked: { -readonly [D in BudgetDimension]?: number } = {};
  for (const [key, value] of Object.entries(members)) {
    const dimension = RUNTIME_DIMENSIONS.find((candidate) => candidate === key);
    if (dimension === undefined || typeof value !== "number") {
      throw makeRealmError("SCHEMA_INVALID");
    }
    asked[dimension] = value;
  }
  return asked;
}

export function runSessionBudgets(
  id: ControlId,
  deps: { readonly stateDir: string },
  sessionId: string,
  handle: Pick<RealmHandle, "budgets"> | undefined,
  params: unknown,
): ControlReply {
  try {
    if (handle === undefined) {
      throw makeRealmError("REALM_NOT_ACTIVE");
    }
    const gate = handle.budgets;
    if (gate === undefined) {
      throw makeRealmError("POLICY_DENIED");
    }
    const asked = requestedBudgets(params);
    if (asked === undefined) {
      return { id, result: { budgets: gate.budgets } };
    }
    const budgets = gate.tighten(asked);
    appendAudit(deps.stateDir, { sessionId, tool: "session-budgets.tighten", outcome: "ok", correlationId: newCorrelationId() });
    return { id, result: { budgets } };
  } catch (error: unknown) {
    return refusalReply(id, error);
  }
}
