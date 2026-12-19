// The disk-budget admission of a workspace snapshot (Realm 20, E15, FF-H-2). Every path that copies the workspace into a
// checkpoint (the dispatcher's checkpoint_create, the daemon's boundary method, the Great Reset's pre-reset snapshot, the CLI
// create and boundary) is admitted through one function: the checkpoint library calls it after it has scanned the workspace and
// before it copies a byte, with the bytes the snapshot is about to add (the sum of the scanned entry sizes). The session's
// footprint already on disk plus that projection must stay within diskMb, so a snapshot that would overshoot the budget is
// refused before it is written (BUDGET_EXCEEDED, reported), not after.

import { existsSync } from "node:fs";
import { appendAudit } from "../audit/log.js";
import type { BudgetsPolicy, Policy } from "../contract/validate.js";
import { BudgetExceededError, breachFor } from "../core/budgets.js";
import { loadPolicyFile } from "../core/policy.js";
import { withTimeout } from "../core/timeout.js";
import type { EventEmitter } from "../events/emitter.js";
import { sessionFootprintBytes } from "./footprint.js";
import { createBudgetReporter, type BudgetReporter } from "./report.js";

const MIB = 1024 * 1024;
// The bound on measuring the session's footprint (the workspace walk can be long on a large tree).
const FOOTPRINT_MEASURE_TIMEOUT_MS = 30_000;

// Admits (resolves) or refuses (rejects with BudgetExceededError) a snapshot that would add `projectedBytes`.
export type SnapshotAdmission = (projectedBytes: number) => Promise<void>;

interface AdmitRequest {
  readonly budgets: BudgetsPolicy;
  readonly reporter: BudgetReporter;
  // The session's footprint in bytes now. Absent, nothing can be measured and the snapshot is admitted.
  readonly measureDiskBytes: (() => Promise<number>) | undefined;
  readonly projectedBytes: number;
}

// The one admission decision. A budget with no diskMb, or no way to measure, admits without measuring. The breach is the hard
// level when footprint plus projection is over the limit, which is the level `observeDisk` and the soft band use too (over is
// hard, so the seams agree at the boundary). A soft projection is reported and admitted.
export async function admitSnapshotBytes(request: AdmitRequest): Promise<void> {
  const { budgets, reporter, measureDiskBytes } = request;
  if (budgets.diskMb === undefined || measureDiskBytes === undefined) {
    return;
  }
  const usedBytes = await withTimeout(measureDiskBytes(), FOOTPRINT_MEASURE_TIMEOUT_MS, "TOOL_TIMEOUT");
  const breach = breachFor(budgets, "diskMb", (usedBytes + request.projectedBytes) / MIB);
  if (breach === undefined) {
    return;
  }
  reporter.report(breach);
  if (breach.level === "hard") {
    throw new BudgetExceededError(breach);
  }
}

interface AdmissionScope {
  readonly stateDir: string;
  readonly sessionId: string;
  // The canonical root of the session's workspace.
  readonly workspaceRoot: string;
  // The policy's budgets (a session's tightening applies only through a live gate, which the daemon prefers when it has one).
  readonly budgets: BudgetsPolicy | undefined;
  readonly events?: Pick<EventEmitter, "emit">;
}

// The admission of a session that has no live budget gate (a stopped project, the CLI, a reset): the policy's diskMb over the
// workspace and checkpoint footprint, reporting through the session's audit log and the events fabric. Undefined when the
// policy sets no diskMb: such a snapshot is not budgeted and nothing is measured.
export function snapshotAdmissionFor(scope: AdmissionScope): SnapshotAdmission | undefined {
  const { budgets } = scope;
  if (budgets?.diskMb === undefined) {
    return undefined;
  }
  const reporter = createBudgetReporter({
    sessionId: scope.sessionId,
    audit: (entry) => {
      appendAudit(scope.stateDir, entry);
    },
    ...(scope.events === undefined ? {} : { events: scope.events }),
  });
  return (projectedBytes) =>
    admitSnapshotBytes({
      budgets,
      reporter,
      measureDiskBytes: () => sessionFootprintBytes(scope),
      projectedBytes,
    });
}

interface PolicyFileAdmissionScope extends Omit<AdmissionScope, "budgets"> {
  readonly policyPath: string;
  // Reads the policy (default loadPolicyFile). With a reader supplied the file is always read; without one, a policy file that
  // does not exist reads as no budgets, so a project that never wrote a policy is not refused by a budget it never set.
  readonly readPolicy?: (path: string) => Policy;
}

// The admission for the in-process callers (the CLI's create, boundary and reset): the budgets of the policy file at policyPath.
// A policy that exists but cannot be loaded is thrown, never read as "no budgets": the snapshot is then refused.
export function snapshotAdmissionFromPolicyFile(scope: PolicyFileAdmissionScope): SnapshotAdmission | undefined {
  const { policyPath, readPolicy, ...rest } = scope;
  if (readPolicy === undefined && !existsSync(policyPath)) {
    return undefined;
  }
  return snapshotAdmissionFor({ ...rest, budgets: (readPolicy ?? loadPolicyFile)(policyPath).budgets });
}
