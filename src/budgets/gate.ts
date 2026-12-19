// The runtime budget gate of one session (Realm 20, E15, SPE-51414). It holds the session's effective budgets (the policy's,
// tightened by the session) and enforces the three runtime dimensions at the seams that already exist:
//   writeBytesPerMin  the workspace write handler asks checkWrite before a write is admitted;
//   execWallMs        the dispatcher runs every exec through runExec, which narrows the runner deadline the in-sandbox
//                     watchdog is built from;
//   diskMb            the status usage walk reports through observeDisk, and checkpoint creation asks beforeCheckpoint.
// cpu, memoryMb and pids are not runtime checks: they are container limits applied at create (src/runtime/budget-resources.ts).
//
// A hard breach is reported (audit line, event, log) and refused with BUDGET_EXCEEDED; a soft breach is reported only. A
// soft breach of a continuous quantity (the write window, the disk usage) is reported when the level first rises, not on
// every observation, so a status poll or a busy writer cannot flood the audit log. Every refusal is reported: it is a call.

import type { BudgetsPolicy } from "../contract/validate.js";
import { BudgetExceededError, breachFor, breachOf, type BudgetBreach, type BudgetDimension, type BudgetLevel } from "../core/budgets.js";
import { RealmError } from "../core/errors.js";
import { withTimeout } from "../core/timeout.js";
import type { BudgetReporter } from "./report.js";

// The rolling window of writeBytesPerMin.
const WRITE_WINDOW_MS = 60_000;
const MIB = 1024 * 1024;
// The bound on measuring the session's disk footprint before a checkpoint.
const DISK_MEASURE_TIMEOUT_MS = 10_000;

interface BudgetGateOptions {
  readonly budgets: BudgetsPolicy;
  readonly reporter: BudgetReporter;
  // Wall clock for the write window, in milliseconds. Defaults to Date.now.
  readonly nowMs?: () => number;
  // Monotonic clock for exec timing, in milliseconds. Defaults to performance.now.
  readonly monotonicMs?: () => number;
  // The bytes of the session's persisted footprint: the same walk the status usage reports. Absent, beforeCheckpoint
  // has nothing to measure and allows the checkpoint (the status observation still reports).
  readonly measureDiskBytes?: () => Promise<number>;
}

export interface BudgetGate {
  readonly budgets: BudgetsPolicy;
  // Refuses a write of `bytes` that would take the last minute's writes past writeBytesPerMin (BUDGET_EXCEEDED, reported).
  // A passing write is counted into the window; one that reaches the soft threshold is reported once per rise.
  checkWrite(bytes: number): void;
  // Runs an exec under execWallMs: run receives the runner deadline (the smaller of defaultMs and the budget). A deadline
  // expiry under the budget's bound is the hard breach (BUDGET_EXCEEDED); a call that finishes past the soft threshold is
  // reported as a soft breach.
  runExec<T>(defaultMs: number, run: (deadlineMs: number) => Promise<T>): Promise<T>;
  // Folds one disk usage observation (bytes) into the budget: reports a rise to soft or hard once, never throws.
  observeDisk(usedBytes: number): void;
  // Refuses a checkpoint when the session's footprint has already reached diskMb (BUDGET_EXCEEDED, reported).
  beforeCheckpoint(): Promise<void>;
}

export function createBudgetGate(options: BudgetGateOptions): BudgetGate {
  const { budgets, reporter } = options;
  const nowMs = options.nowMs ?? Date.now;
  const monotonicMs = options.monotonicMs ?? ((): number => performance.now());
  // The writes of the last WRITE_WINDOW_MS: when each landed and how many bytes it carried.
  let recent: { at: number; bytes: number }[] = [];
  // The last level reported for a continuous dimension, so a rise is reported once and a fall re-arms the report.
  const reported = new Map<BudgetDimension, BudgetLevel>();

  const reportRise = (dimension: BudgetDimension, breach: BudgetBreach | undefined): void => {
    if (breach === undefined) {
      reported.delete(dimension);
      return;
    }
    const previous = reported.get(dimension);
    if (previous === "hard" || previous === breach.level) {
      return;
    }
    reported.set(dimension, breach.level);
    reporter.report(breach);
  };

  return {
    budgets,
    checkWrite(bytes) {
      const limit = budgets.writeBytesPerMin;
      if (limit === undefined) {
        return;
      }
      const now = nowMs();
      recent = recent.filter((entry) => now - entry.at < WRITE_WINDOW_MS);
      const total = recent.reduce((sum, entry) => sum + entry.bytes, 0) + bytes;
      const breach = breachFor(budgets, "writeBytesPerMin", total);
      if (breach?.level === "hard") {
        reporter.report(breach);
        throw new BudgetExceededError(breach);
      }
      recent.push({ at: now, bytes });
      reportRise("writeBytesPerMin", breach);
    },
    async runExec(defaultMs, run) {
      const limit = budgets.execWallMs;
      const deadlineMs = limit === undefined ? defaultMs : Math.min(defaultMs, limit);
      const startedAt = monotonicMs();
      let value: Awaited<ReturnType<typeof run>>;
      try {
        value = await run(deadlineMs);
      } catch (error: unknown) {
        if (limit !== undefined && limit < defaultMs && error instanceof RealmError && error.code === "TOOL_TIMEOUT") {
          const breach = breachOf("execWallMs", "hard", limit, Math.max(limit, Math.round(monotonicMs() - startedAt)));
          reporter.report(breach);
          throw new BudgetExceededError(breach);
        }
        throw error;
      }
      const elapsed = Math.round(monotonicMs() - startedAt);
      const slow = limit === undefined ? undefined : breachFor(budgets, "execWallMs", elapsed);
      if (slow?.level === "soft") {
        reporter.report(slow);
      }
      return value;
    },
    observeDisk(usedBytes) {
      reportRise("diskMb", breachFor(budgets, "diskMb", usedBytes / MIB));
    },
    async beforeCheckpoint() {
      const limit = budgets.diskMb;
      if (limit === undefined || options.measureDiskBytes === undefined) {
        return;
      }
      const usedMb = (await withTimeout(options.measureDiskBytes(), DISK_MEASURE_TIMEOUT_MS, "TOOL_TIMEOUT")) / MIB;
      if (usedMb >= limit) {
        const breach = breachOf("diskMb", "hard", limit, usedMb);
        reporter.report(breach);
        throw new BudgetExceededError(breach);
      }
      reportRise("diskMb", breachFor(budgets, "diskMb", usedMb));
    },
  };
}
