// Reboot-drill gate and receipt shape (Phase 63, drill halves: the two live
// invocations belong to the live run). Observable behavior only: the skip
// reason names the first missing prerequisite, and the receipt records what
// the drill observed. No live surface here; the live file owns the units.
//
// Drill (per invocation): realm up on the pre-existing p300b92003e77 project,
// a bounded wait for the sandbox to read Ready (gateway lists it and Podman
// holds a container for it, so the kill lands on a running sandbox and a
// provisioning stall fails with its reason instead), an MCP exec of `sleep`
// through `realm mcp` (startMcpSession, initializeMcp, waitUntilServed,
// callTool), a pre-kill workload check on the daemon request log, SIGKILL of
// the session's holder daemon mid-exec, reboot sim (stop then start of the
// realm-root-* system units as root; the start runs in a finally, so the
// restart is guaranteed), re-up expecting the same session id, and a proving
// MCP exec. The drill never runs `realm down` on the covered project and
// never removes it: the session stays active at the end. A synthetic
// invocation is residue-proof: after down the cleanup deletes any
// gateway-level remainder by name with bounded retries (down leaves
// provisioning records) and only then asserts zero residue.
//
// Workload guardrail (orchestrator, 2026-11-29): immediately pre-kill, the
// drill scans the request-log lines appended since the invocation began and
// requires zero tool.result lines — a completed tool call is the observable
// live workload, and the drill's own sleep is still in flight, so any
// tool.result in the span is foreign. A foreign line switches the invocation
// to a synthetic scratch project (recorded as a deviation) instead of
// covering p300b92003e77.
//
// Sabotage variant (orchestrator decision, 2026-11-29): drill-level
// isolation (option B). A corrupt checkpoint copy refuses SCHEMA_INVALID
// with the workspace intact — that fail-closed property is proved in
// test/session/checkpoint-sabotage.test.ts, on an isolated copy inside the
// test's own state root. Quarantine-on-restore is NOT implemented: it is a
// new product surface with open retention/quota/listing questions.
// OPEN decision: quarantine-on-restore stays open for a future design phase
// (questions: how long a quarantined checkpoint is kept, how it counts
// against snapshot quotas, and what surface lists it). No quarantine concept
// exists in src/ today; none is invented here.

import { isAbsolute } from "node:path";
import {
  LIVE_RUN_AS_USER_VARIABLE,
  productionSkipReason,
  type ProductionGateInputs,
} from "./production-live.js";

export const LIVE_DRILL_VARIABLE = "REALM_LIVE_DRILL";
export const DRILL_EVIDENCE_DIR_VARIABLE = "REALM_DRILL_EVIDENCE_DIR";
// The account every live leg runs as. The drill itself runs as root (only
// root cycles the system units), but every realm, openshell and podman
// client spawn runs through `runuser -u realm --`, so realm-owned state is
// never touched as root (root against realm state refuses SCHEMA_INVALID).
export const DRILL_RUN_AS_USER = "realm";

// The system units the reboot sim cycles, in stop order. Start order is the
// reverse: podman first, then the driver, then the gateway.
export const REALM_UNITS_STOP_ORDER: readonly string[] = Object.freeze([
  "realm-root-openshell-gateway.service",
  "realm-root-compute-driver.service",
  "realm-root-podman.service",
]);

export const REALM_UNITS_START_ORDER: readonly string[] = Object.freeze([
  ...REALM_UNITS_STOP_ORDER,
].reverse());

// The reason the reboot drill cannot run, or false. The first missing
// prerequisite, in this order: the production gate (the same inputs
// productionSkipReason takes), the opt-in REALM_LIVE_DRILL exactly "1" (the
// test never sets it), an evidence directory that is an absolute path to an
// existing directory, uid 0 (only root can stop and start system units),
// and REALM_LIVE_RUN_AS_USER naming the realm account (every live leg runs
// as realm through runuser, never as root against realm state).
// The reason names the variable, never a value.
export function rebootDrillSkipReason(
  inputs: ProductionGateInputs & { readonly uid: number | undefined },
): string | false {
  const production = productionSkipReason(inputs);
  if (production !== false) {
    return production;
  }
  if (inputs.env[LIVE_DRILL_VARIABLE] !== "1") {
    return `${LIVE_DRILL_VARIABLE}=1 is not set; the reboot drill needs an explicit operator opt-in`;
  }
  const evidenceDir = inputs.env[DRILL_EVIDENCE_DIR_VARIABLE];
  if (evidenceDir === undefined || !isAbsolute(evidenceDir) || !inputs.isDirectory(evidenceDir)) {
    return `${DRILL_EVIDENCE_DIR_VARIABLE} is not an absolute path to an existing directory; the receipt of each invocation is written there, outside the repository`;
  }
  if (inputs.uid !== 0) {
    return "the reboot drill must run as root; only root can stop and start the realm-root-* system units";
  }
  if (inputs.env[LIVE_RUN_AS_USER_VARIABLE] !== DRILL_RUN_AS_USER) {
    return `${LIVE_RUN_AS_USER_VARIABLE}=${DRILL_RUN_AS_USER} is not set; every live leg runs as the realm account through runuser, never as root against realm state`;
  }
  return false;
}

// What the drill confirmed about the pre-existing p300b92003e77 session
// before covering it. The drill covers the session only after the record,
// the gateway and `realm status` all agree it is active.
export interface PriorSessionObservation {
  readonly record: "absent" | "present";
  readonly recordState: string;
  readonly runnerPidAlive: boolean;
  readonly sandboxPresent: boolean;
  readonly holderPid: number | null;
  readonly statusActive: boolean;
}

// How an invocation ran: covered (the p300b92003e77 project, left active) or
// synthetic (a scratch project below the workspace root, brought down and
// removed). A synthetic run records why the covered run was declined.
export type DrillMode = "covered" | "synthetic";

export interface DrillUnitCycle {
  readonly unit: string;
  readonly stoppedOk: boolean;
  readonly restartedOk: boolean;
  readonly activeAfterRestart: boolean;
}

export interface DrillReceipt {
  // Schema version of this receipt shape. Bump when a field is added,
  // removed or reinterpreted, so scheduled runs stay comparable.
  readonly version: 1;
  readonly invocation: number;
  readonly mode: DrillMode;
  readonly deviation: string | null;
  readonly sessionId: string;
  readonly sandbox: string;
  readonly priorSession: PriorSessionObservation;
  // The in-flight `sleep` exec never succeeds: "rejected" (the request
  // fails once the holder is dead) or "error-result" (it answers isError).
  readonly midExecOutcome: "rejected" | "error-result";
  readonly units: readonly DrillUnitCycle[];
  readonly reupActive: boolean;
  readonly proveExecExitCode: number;
  readonly ok: boolean;
}
