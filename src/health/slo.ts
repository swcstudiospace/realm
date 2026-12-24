// The sandbox health SLOs (Realm 20 E12, SPE-52107): the service level indicators of one session, the targets the policy sets for
// them, and a rolling-window evaluator that judges the one against the other. The evaluator is pure: it reads no clock, file or
// environment, the caller hands it the samples and the time, so a test with a fake clock reproduces any window rollover exactly.
//
// Indicators (docs/health-slos.md):
//   status-latency  the share of status replies slower than the statusP95Ms target, against the 5 percent a p95 target allows;
//   exec-success    the share of exec and run_code calls that failed for a service reason, against 1 - execSuccessRatio;
//   probe-success   the share of runner liveness probes that failed, against 1 - probeSuccessRatio;
//   recoveries      the revive, reconcile and refresh recoveries begun, against maxRecoveries;
//   start-latency   the share of starts (an up that takes the session to active) slower than the startP95Ms target, against 5 percent;
//   wedges          the wedge fences (a heartbeat-dead driver over an unresponsive runner) against maxWedges;
//   broker-success  the share of admitted brokered credential requests the credential source could not answer, against
//                   1 - brokerSuccessRatio.
// Each indicator gets a burn rate, the rate at which the window spends its error budget: 1 spends exactly the budget over the window,
// 2 spends it twice over. The session verdict follows the worst burn rate: healthy at 1 or below (every target met), degraded above 1,
// burning at the policy burnThreshold or above. An indicator with fewer than MIN_SLI_SAMPLES events in the window has no verdict of
// its own (insufficient data burns nothing): one failed call out of one is an anecdote, not a burn.

import type { HealthPolicy, Policy } from "../contract/validate.js";
import type { HealthVerdict } from "../observe/metrics.js";

export type SliId = "status-latency" | "exec-success" | "probe-success" | "recoveries" | "start-latency" | "wedges" | "broker-success";

// The fewest events an indicator needs in the window before it can burn.
const MIN_SLI_SAMPLES = 5;
// The share of status replies a p95 target allows to be slow.
const STATUS_LATENCY_BUDGET = 0.05;
// The burn rate an exhausted zero budget reports, so a rate is always finite and fits the policy bound of burnThreshold.
const BURN_RATE_CAP = 1000;

const DEFAULT_HEALTH_POLICY: HealthPolicy = Object.freeze({
  windowMs: 3_600_000,
  burnThreshold: 2,
  targets: Object.freeze({ statusP95Ms: 2000, execSuccessRatio: 0.99, probeSuccessRatio: 0.99, maxRecoveries: 3, startP95Ms: 60_000, maxWedges: 1, brokerSuccessRatio: 0.99 }),
  heal: Object.freeze({ enabled: false, sustainedEvaluations: 3, maxAttemptsPerWindow: 2, cooldownMs: 600_000 }),
});

// The health policy of a policy: always present on a validated one (the schema fills the defaults), and the same defaults for a hand-built literal that has none.
export function healthPolicyOf(policy: Policy): HealthPolicy {
  return policy.health ?? DEFAULT_HEALTH_POLICY;
}

export interface StatusSample {
  readonly atMs: number;
  readonly latencyMs: number;
}
export interface OutcomeSample {
  readonly atMs: number;
  readonly ok: boolean;
}

// The events of one session. Times are the caller's monotonic clock in milliseconds (a wall clock that steps would hide or erase
// history); the evaluator keeps only those inside the window.
export interface SliSamples {
  readonly status: readonly StatusSample[];
  readonly exec: readonly OutcomeSample[];
  readonly probe: readonly OutcomeSample[];
  readonly recoveries: readonly number[];
  // The time each start took to reach a settled answer.
  readonly start: readonly StatusSample[];
  // The times of the wedge fences.
  readonly wedges: readonly number[];
  // Brokered credential requests that policy admitted: ok when the source answered, not ok when it failed.
  readonly broker: readonly OutcomeSample[];
}

export interface SliReading {
  readonly id: SliId;
  // Events inside the window.
  readonly samples: number;
  // The measured value: the p95 latency in ms, a success ratio, or the recovery count; null with no events.
  readonly value: number | null;
  readonly target: number;
  // 0 when the indicator has too few events to burn.
  readonly burnRate: number;
}

export interface HealthReport {
  readonly verdict: HealthVerdict;
  // The worst burn rate of the indicators, rounded to three decimals.
  readonly burnRate: number;
  readonly windowMs: number;
  readonly evaluatedAtMs: number;
  // One reading per indicator, in SliId declaration order.
  readonly slis: readonly SliReading[];
}

// The additive summary a status reply carries.
export interface HealthSummary {
  readonly verdict: HealthVerdict;
  readonly burnRate: number;
  readonly windowMs: number;
  readonly evaluatedAt: string;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function inWindow(atMs: number, nowMs: number, windowMs: number): boolean {
  return atMs > nowMs - windowMs && atMs <= nowMs;
}

// bad events over total, against the error budget. A zero budget burns at the cap on any bad event and not at all otherwise.
function ratioBurn(bad: number, total: number, budget: number): number {
  if (total === 0 || bad === 0) {
    return 0;
  }
  const rounded = Math.round(budget * 1_000_000) / 1_000_000;
  return rounded <= 0 ? BURN_RATE_CAP : Math.min(BURN_RATE_CAP, round3(bad / total / rounded));
}

// The nearest-rank 95th percentile of the latencies: the smallest sample with at least 95 percent of the samples at or below it.
function p95Of(latencies: readonly number[]): number | null {
  if (latencies.length === 0) {
    return null;
  }
  const sorted = [...latencies].sort((left, right) => left - right);
  const rank = Math.max(1, Math.ceil(sorted.length * 0.95));
  return sorted[rank - 1] ?? null;
}

function outcomeReading(id: SliId, samples: readonly OutcomeSample[], target: number): SliReading {
  const bad = samples.filter((sample) => !sample.ok).length;
  const total = samples.length;
  return {
    id,
    samples: total,
    value: total === 0 ? null : round3((total - bad) / total),
    target,
    burnRate: total < MIN_SLI_SAMPLES ? 0 : ratioBurn(bad, total, 1 - target),
  };
}

function latencyReading(id: SliId, samples: readonly StatusSample[], target: number): SliReading {
  const slow = samples.filter((sample) => sample.latencyMs > target).length;
  return {
    id,
    samples: samples.length,
    value: p95Of(samples.map((sample) => sample.latencyMs)),
    target,
    burnRate: samples.length < MIN_SLI_SAMPLES ? 0 : ratioBurn(slow, samples.length, STATUS_LATENCY_BUDGET),
  };
}

function countReading(id: SliId, count: number, max: number): SliReading {
  return {
    id,
    samples: count,
    value: count,
    target: max,
    burnRate: count === 0 ? 0 : max === 0 ? BURN_RATE_CAP : Math.min(BURN_RATE_CAP, round3(count / max)),
  };
}

// Judges the window ending at nowMs, on the clock the samples were stamped with (the monotonic one). wallMs is the wall time of the
// same instant, reported as when the report was made; it defaults to nowMs for a caller that has one clock.
export function evaluateHealth(samples: SliSamples, policy: HealthPolicy, nowMs: number, wallMs: number = nowMs): HealthReport {
  const { windowMs, targets } = policy;
  const status = samples.status.filter((sample) => inWindow(sample.atMs, nowMs, windowMs));
  const exec = samples.exec.filter((sample) => inWindow(sample.atMs, nowMs, windowMs));
  const probe = samples.probe.filter((sample) => inWindow(sample.atMs, nowMs, windowMs));
  const recoveries = samples.recoveries.filter((atMs) => inWindow(atMs, nowMs, windowMs)).length;
  const start = samples.start.filter((sample) => inWindow(sample.atMs, nowMs, windowMs));
  const wedges = samples.wedges.filter((atMs) => inWindow(atMs, nowMs, windowMs)).length;
  const broker = samples.broker.filter((sample) => inWindow(sample.atMs, nowMs, windowMs));
  const readings: readonly SliReading[] = [
    latencyReading("status-latency", status, targets.statusP95Ms),
    outcomeReading("exec-success", exec, targets.execSuccessRatio),
    outcomeReading("probe-success", probe, targets.probeSuccessRatio),
    countReading("recoveries", recoveries, targets.maxRecoveries),
    latencyReading("start-latency", start, targets.startP95Ms),
    countReading("wedges", wedges, targets.maxWedges),
    outcomeReading("broker-success", broker, targets.brokerSuccessRatio),
  ];
  const burnRate = readings.reduce((worst, reading) => Math.max(worst, reading.burnRate), 0);
  const verdict: HealthVerdict = burnRate >= policy.burnThreshold ? "burning" : burnRate > 1 ? "degraded" : "healthy";
  return { verdict, burnRate, windowMs, evaluatedAtMs: wallMs, slis: readings };
}

export function healthSummaryOf(report: HealthReport): HealthSummary {
  return {
    verdict: report.verdict,
    burnRate: report.burnRate,
    windowMs: report.windowMs,
    evaluatedAt: new Date(report.evaluatedAtMs).toISOString(),
  };
}
