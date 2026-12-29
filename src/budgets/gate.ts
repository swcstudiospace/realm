// The runtime budget gate of one session (Realm 20, E15, SPE-51414). It holds the session's effective budgets (the policy's,
// tightened by the session) and enforces the three runtime dimensions at the seams that already exist:
//   writeBytesPerMin  the workspace write handler asks checkWrite before a write is admitted;
//   execWallMs        the dispatcher runs every exec through runExec, which narrows the runner deadline the in-sandbox
//                     watchdog is built from;
//   diskMb            the daemon's disk monitor reports the session footprint (workspace plus checkpoints) through observeDisk on a
//                     timer; the workspace write handler refuses a write that would take the last observation past the limit, and
//                     every snapshot is admitted through admitSnapshot with the bytes it is about to add. A footprint rising
//                     towards the limit is forecast (realm.budget.forecast) before it is crossed. Bytes an exec writes are
//                     observed, not refused: a refusal there would block the exec that frees the space.
// cpu, memoryMb and pids are not runtime checks: they are container limits applied at create (src/runtime/budget-resources.ts).
//
// A hard breach is reported (audit line, event, log) and refused with BUDGET_EXCEEDED; a soft breach is reported only. A
// soft breach of a continuous quantity (the write window, the disk usage) is reported when the level first rises, not on
// every observation, so a status poll or a busy writer cannot flood the audit log. Every refusal is reported: it is a call.

import type { BudgetsPolicy } from "../contract/validate.js";
import {
  BUDGET_RANGES,
  BudgetExceededError,
  breachFor,
  breachOf,
  resolveSessionBudgets,
  type BudgetBreach,
  type BudgetDimension,
  type BudgetLevel,
  type SessionBudgets,
} from "../core/budgets.js";
import { makeRealmError, RealmError } from "../core/errors.js";
import { FORECAST_HORIZON_MS, FORECAST_WINDOW_MS, forecastExhaustion, type UsageSample } from "./forecast.js";
import type { BudgetReporter } from "./report.js";
import { admitSnapshotBytes } from "./snapshot-admission.js";

// The rolling window of writeBytesPerMin.
const WRITE_WINDOW_MS = 60_000;
const MIB = 1024 * 1024;
// The most disk observations kept for the forecast: more than the window holds at any realistic cadence.
const MAX_DISK_SAMPLES = 128;

interface BudgetGateOptions {
  readonly budgets: BudgetsPolicy;
  readonly reporter: BudgetReporter;
  // Monotonic clock for the write window and exec timing, in milliseconds. Defaults to performance.now. The write window is on it
  // too: a wall clock that steps back would keep old writes in the window (a false refusal), and one that steps forward would empty
  // it (a burst past the budget).
  readonly monotonicMs?: () => number;
  // The bytes of the session's footprint (src/budgets/footprint.ts: workspace plus checkpoints). Absent, admitSnapshot has
  // nothing to measure and admits the snapshot.
  readonly measureDiskBytes?: () => Promise<number>;
}

export interface BudgetGate {
  // The effective budgets now: the policy's, tightened by every tighten call so far.
  readonly budgets: BudgetsPolicy;
  // Refuses a write of `bytes` that would take the last minute's writes past writeBytesPerMin (BUDGET_EXCEEDED, reported).
  // A passing write is counted into the window; one that reaches the soft threshold is reported once per rise.
  checkWrite(bytes: number): void;
  // Runs an exec under execWallMs: run receives the runner deadline (the smaller of defaultMs and the budget). A deadline
  // expiry under the budget's bound is the hard breach (BUDGET_EXCEEDED); a call that finishes past the soft threshold is
  // reported as a soft breach.
  runExec<T>(defaultMs: number, run: (deadlineMs: number) => Promise<T>): Promise<T>;
  // Folds one disk footprint observation (bytes) into the budget: reports a rise to soft or hard once, forecasts exhaustion once
  // per rise when the observations trend to the limit within the horizon, and remembers the observation for checkWrite. Never throws.
  observeDisk(usedBytes: number): void;
  // Admits a snapshot that is about to add `projectedBytes` to the footprint, or refuses it when the footprint plus the projection
  // is over diskMb (BUDGET_EXCEEDED, reported). The checkpoint library calls it after its scan and before its copy.
  admitSnapshot(projectedBytes: number): Promise<void>;
  // Tightens the effective budgets with a session's own values (never a raise: BUDGET_EXCEEDED; out of range or unknown:
  // SCHEMA_INVALID) and re-judges the last disk observation against them. Returns the budgets now in force. Only the dimensions
  // enforced at runtime (diskMb, execWallMs, writeBytesPerMin) take effect here: the container limits were fixed at create.
  tighten(session: SessionBudgets): BudgetsPolicy;
  // Raises one limit an operator-approved extension granted. A limit at or below the one in force changes nothing, so
  // applying the same grant again is a no-op; a value out of the dimension's range is SCHEMA_INVALID, and so is a
  // dimension with no limit.
  raise(dimension: RaisableDimension, limit: number): BudgetsPolicy;
  // The newest hard breach of each dimension, until its limit is raised: what an extension request is made from.
  readonly exhausted: ReadonlyMap<BudgetDimension, BudgetBreach>;
}

// The limits enforced at runtime that an extension can move. writeBytesPerMin recovers by itself within a minute.
export type RaisableDimension = "diskMb" | "execWallMs";

export function createBudgetGate(options: BudgetGateOptions): BudgetGate {
  const exhausted = new Map<BudgetDimension, BudgetBreach>();
  const reporter: BudgetReporter = {
    report(breach, correlationId) {
      if (breach.level === "hard") {
        exhausted.set(breach.dimension, breach);
      }
      options.reporter.report(breach, correlationId);
    },
    forecast(forecast, correlationId) {
      options.reporter.forecast(forecast, correlationId);
    },
  };
  let budgets = options.budgets;
  const monotonicMs = options.monotonicMs ?? ((): number => performance.now());
  // The writes of the last WRITE_WINDOW_MS: when each landed and how many bytes it carried.
  let recent: { at: number; bytes: number }[] = [];
  // The last level reported for a continuous dimension, so a rise is reported once and a fall re-arms the report.
  const reported = new Map<BudgetDimension, BudgetLevel>();
  // The last disk footprint observed, for the write refusal; and the recent observations the forecast reads.
  let lastDiskBytes: number | undefined;
  let samples: UsageSample[] = [];
  let forecasted = false;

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

  // Folds one disk observation: the level report, the sample and the forecast.
  const observe = (usedBytes: number): void => {
    lastDiskBytes = usedBytes;
    reportRise("diskMb", breachFor(budgets, "diskMb", usedBytes / MIB));
    const limit = budgets.diskMb;
    if (limit === undefined) {
      samples = [];
      forecasted = false;
      return;
    }
    const now = monotonicMs();
    samples = [...samples.filter((sample) => now - sample.atMs <= FORECAST_WINDOW_MS), { atMs: now, bytes: usedBytes }].slice(-MAX_DISK_SAMPLES);
    const forecast = forecastExhaustion(samples, limit * MIB, now);
    if (forecast === undefined) {
      forecasted = false;
    } else if (!forecasted) {
      forecasted = true;
      reporter.forecast({
        dimension: "diskMb",
        limit,
        observed: usedBytes / MIB,
        unit: "MiB",
        ratePerMinute: forecast.bytesPerMinute / MIB,
        exhaustsInSeconds: Math.round(forecast.exhaustsInMs / 1000),
        horizonSeconds: FORECAST_HORIZON_MS / 1000,
      });
    }
  };

  // Refuses a write that would take the last disk observation past diskMb.
  const checkDiskForWrite = (bytes: number): void => {
    if (budgets.diskMb === undefined || lastDiskBytes === undefined) {
      return;
    }
    const breach = breachFor(budgets, "diskMb", (lastDiskBytes + bytes) / MIB);
    if (breach?.level === "hard") {
      reporter.report(breach);
      throw new BudgetExceededError(breach);
    }
  };

  return {
    get budgets() {
      return budgets;
    },
    checkWrite(bytes) {
      checkDiskForWrite(bytes);
      const limit = budgets.writeBytesPerMin;
      if (limit === undefined) {
        return;
      }
      const now = monotonicMs();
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
      observe(usedBytes);
    },
    admitSnapshot(projectedBytes) {
      return admitSnapshotBytes({ budgets, reporter, measureDiskBytes: options.measureDiskBytes, projectedBytes });
    },
    exhausted,
    raise(dimension, limit) {
      const current = budgets[dimension];
      const { min, max } = BUDGET_RANGES[dimension];
      if (current === undefined || !Number.isInteger(limit) || limit < min || (max !== undefined && limit > max)) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      if (limit <= current) {
        return budgets;
      }
      budgets = { ...budgets, [dimension]: limit };
      exhausted.delete(dimension);
      reported.delete(dimension);
      if (dimension === "diskMb") {
        samples = [];
        forecasted = false;
        if (lastDiskBytes !== undefined) {
          observe(lastDiskBytes);
        }
      }
      return budgets;
    },
    tighten(session) {
      budgets = resolveSessionBudgets(budgets, session) ?? budgets;
      reported.clear();
      samples = [];
      forecasted = false;
      if (lastDiskBytes !== undefined) {
        observe(lastDiskBytes);
      }
      return budgets;
    },
  };
}
