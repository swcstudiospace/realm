// The informative attach-latency SLO item (Phase 61). Cold-attach latency is
// measured live by test/integration/attach-latency-live.ts (n >= 20 cold and
// warm, median + p95, never a blended number); live wall-clock numbers stay as
// recorded evidence. This doctor row only reports the recorded baseline
// against the owner-accepted budget: it warns, never fails, and the doctor
// exit stays 0. The CI perf gate (scripts/check/attach-timing-gate.mjs)
// enforces hermetic timings only.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { withTimeout } from "../core/timeout.js";
import type { CheckResult } from "./checks.js";

export interface LatencyBudgetMs {
  // The owner-accepted ceiling for the cold p95 and the warm p95, in milliseconds.
  readonly coldP95Ms: number;
  readonly warmP95Ms: number;
}

// Owner-accepted starting budget (Phase 61): a cold attach creates a
// container, so its p95 ceiling is minutes; a warm attach reuses the live
// session, so its p95 ceiling is seconds. The owner adjusts these numbers,
// never the warn-only posture of this row.
export const DEFAULT_LATENCY_BUDGET_MS: LatencyBudgetMs = {
  coldP95Ms: 180_000,
  warmP95Ms: 30_000,
};

export interface LatencySummaryMs {
  readonly count: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
}

export interface LatencyBaseline {
  readonly version: 1;
  readonly recordedAt: string;
  readonly realmVersion: string;
  readonly cold: LatencySummaryMs;
  readonly warm: LatencySummaryMs;
  readonly budgetMs?: LatencyBudgetMs;
}

// Nearest-rank percentiles over a copy, so the caller's order is kept. Empty
// input gives zeros with a zero count, never NaN: an empty run is "no data",
// not a fast run.
export function summarizeLatencies(samplesMs: readonly number[]): LatencySummaryMs {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  if (sorted.length === 0) {
    return { count: 0, p50Ms: 0, p95Ms: 0 };
  }
  const rank = (p: number): number => {
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[index] ?? 0;
  };
  return { count: sorted.length, p50Ms: rank(50), p95Ms: rank(95) };
}

function isLatencySummary(value: unknown): value is LatencySummaryMs {
  if (typeof value !== "object" || value === null || !("count" in value && "p50Ms" in value && "p95Ms" in value)) {
    return false;
  }
  return (
    typeof value.count === "number" &&
    typeof value.p50Ms === "number" &&
    typeof value.p95Ms === "number"
  );
}

function isLatencyBudget(value: unknown): value is LatencyBudgetMs {
  if (typeof value !== "object" || value === null || !("coldP95Ms" in value && "warmP95Ms" in value)) {
    return false;
  }
  return typeof value.coldP95Ms === "number" && typeof value.warmP95Ms === "number";
}

function isLatencyBaseline(value: unknown): value is LatencyBaseline {
  if (
    typeof value !== "object" ||
    value === null ||
    !("version" in value && "recordedAt" in value && "realmVersion" in value && "cold" in value && "warm" in value)
  ) {
    return false;
  }
  if (value.version !== 1) {
    return false;
  }
  const budget: unknown = "budgetMs" in value ? value.budgetMs : undefined;
  if (budget !== undefined && !isLatencyBudget(budget)) {
    return false;
  }
  return (
    typeof value.recordedAt === "string" &&
    typeof value.realmVersion === "string" &&
    isLatencySummary(value.cold) &&
    isLatencySummary(value.warm)
  );
}

export interface LatencySloCheckOptions {
  // The state directory (D-37), resolved by the caller.
  readonly stateDir: string;
  // Test seam. Reads the recorded baseline; absent, the row reports "no baseline".
  readonly readBaseline?: (stateDir: string) => Promise<LatencyBaseline | null>;
  // The bound on the baseline read, in milliseconds. Defaults to 5000.
  readonly timeoutMs?: number;
}

const LATENCY_READ_TIMEOUT_MS = 5_000;
const LATENCY_BASELINE_RELATIVE = join("latency", "baseline.json");

async function readBaselineFile(stateDir: string): Promise<LatencyBaseline | null> {
  let raw: string;
  try {
    raw = await readFile(join(stateDir, LATENCY_BASELINE_RELATIVE), "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!isLatencyBaseline(parsed)) {
    return null;
  }
  return parsed;
}

export async function latencySloCheck(options: LatencySloCheckOptions): Promise<CheckResult> {
  const id = "attach-latency-slo" as const;
  let baseline: LatencyBaseline | null;
  try {
    const read = options.readBaseline ?? readBaselineFile;
    baseline = await withTimeout(
      read(options.stateDir),
      options.timeoutMs ?? LATENCY_READ_TIMEOUT_MS,
      "TOOL_TIMEOUT",
    );
  } catch {
    return {
      id,
      status: "warn",
      detail: "the attach-latency baseline is unreadable; no SLO verdict on this run",
      fix: "run the stage-61 live harness to record test/integration/attach-latency-live.ts numbers",
    };
  }
  if (baseline === null) {
    return {
      id,
      status: "warn",
      detail: "no attach-latency baseline is recorded; live wall-clock numbers stay as recorded evidence",
      fix: "run the stage-61 live harness to record test/integration/attach-latency-live.ts numbers",
    };
  }
  const budget = baseline.budgetMs ?? DEFAULT_LATENCY_BUDGET_MS;
  const detail =
    `cold p50 ${String(baseline.cold.p50Ms)} ms, p95 ${String(baseline.cold.p95Ms)} ms over ${String(baseline.cold.count)} runs ` +
    `(budget p95 ${String(budget.coldP95Ms)} ms); warm p50 ${String(baseline.warm.p50Ms)} ms, ` +
    `p95 ${String(baseline.warm.p95Ms)} ms over ${String(baseline.warm.count)} runs ` +
    `(budget p95 ${String(budget.warmP95Ms)} ms); recorded ${baseline.recordedAt} on realm ${baseline.realmVersion}`;
  if (baseline.cold.p95Ms <= budget.coldP95Ms && baseline.warm.p95Ms <= budget.warmP95Ms) {
    return { id, status: "pass", detail, fix: null };
  }
  // Over budget still warns only: this row is informative, never a gate, and the doctor exit stays 0.
  return {
    id,
    status: "warn",
    detail: `${detail}; over budget`,
    fix: "an over-budget SLO warns only; re-run the stage-61 live harness on a quiet host before changing the budget",
  };
}
