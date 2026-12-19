// The sandbox health monitor of the daemon (Realm 20 E11 and E12). Two periodic jobs over the sessions the daemon holds:
//
//   evaluate      judges each session's SLIs over the policy's rolling window (src/health/slo.ts), publishes the verdict in the metrics
//                 and the status reply, and, when the burn is sustained and the policy allows it, runs the existing bounded heal loop
//                 for that session (src/doctor/heal.ts, through the session's own dispatcher) under the governor's bounds
//                 (src/health/heal-governor.ts). Heal never runs for a session that is not bound, an attempt is audited before it runs
//                 (an attempt that cannot be audited is not made), and no repair is added here: the loop's own seams are the only ones.
//   observeDrift  the environment-parity sentinel (src/health/drift.ts): read-only observation of each active session against the
//                 baseline, a persisted last report, a metric and an audit line per dimension that starts or stops drifting.
//
// Both jobs are plain methods that the timers call; a test calls them directly with an injected clock. A job that is still running
// when its timer fires again is not started twice. The monitor never throws into the daemon: a failure is a log line.

import type { AuditEntryInput } from "../audit/log.js";
import type { Policy } from "../contract/validate.js";
import { RealmError, type ErrorCode } from "../core/errors.js";
import type { State } from "../core/states.js";
import type { EventEmitter } from "../events/emitter.js";
import { withTimeout } from "../core/timeout.js";
import type { Logger } from "../observe/logger.js";
import { newCorrelationId } from "../observe/ids.js";
import type { Metrics } from "../observe/metrics.js";
import {
  driftSummaryOf,
  evaluateDrift,
  type DriftBaseline,
  type DriftDimensionId,
  type DriftReport,
  type DriftSummary,
} from "./drift.js";
import { writeDriftReport } from "./drift-store.js";
import type { ContainerObservation, DriftObserver } from "./drift-observer.js";
import { HealGovernor } from "./heal-governor.js";
import { issueHealReceipt } from "./heal-receipt.js";
import { scopeMetrics, SliRecorder } from "./sli-recorder.js";
import { evaluateHealth, healthPolicyOf, healthSummaryOf, type HealthReport, type HealthSummary } from "./slo.js";

// The longest one heal attempt is waited for before the monitor records it as timed out. The heal loop bounds its own rounds and
// carries on to the end of its repair even then (abandoning a half-applied repair is worse), but the monitor's tick must not wait
// on it for ever, and the session stays marked in flight until the loop settles, so no second heal overlaps it.
const HEAL_DEADLINE_MS = 120_000;
// The bound of one drift observation of one session.
const OBSERVE_DEADLINE_MS = 60_000;

interface MonitoredSession {
  readonly sessionId: string;
  readonly state: State;
  // The realpath of the root the session is pinned to.
  readonly workspaceRoot: string;
}

// The outcome of one heal attempt: ok when the loop ran (healthy says whether it left the realm healthy), or the catalogue code that
// refused it.
export interface HealAttemptResult {
  readonly outcome: "ok" | ErrorCode;
  readonly healthy: boolean;
  // What the loop reported, for the receipt: its rounds, the repairs it applied and the check ids still failing.
  readonly rounds?: number;
  readonly applied?: number;
  readonly remaining?: readonly string[];
}

interface DriftSentinel {
  readonly baseline: DriftBaseline;
  readonly observer: DriftObserver;
  // The digest of the policy file as it loads now, or undefined when it cannot be loaded.
  readonly policyDigestNow: () => string | undefined;
  // Persists a report. Defaults to writeDriftReport over the state directory.
  readonly persist?: (report: DriftReport) => void;
}

export interface HealthMonitorDeps {
  readonly policy: Policy;
  readonly stateDir: string;
  readonly metrics: Metrics;
  readonly logger: Logger;
  // The wall clock: the times a report and a receipt state, and the drift sentinel's.
  readonly nowMs: () => number;
  // The monotonic clock the SLI windows, the heal cooldown and the attempt cap are measured on: a wall clock that steps would hide
  // recent failures or erase history, and reopen or freeze the heal bounds. Defaults to nowMs for a caller that has one clock.
  readonly monotonicMs?: () => number;
  // The cadence of the evaluate and observeDrift timers, in milliseconds.
  readonly intervalMs: number;
  readonly driftIntervalMs: number;
  readonly sessions: () => readonly MonitoredSession[];
  // Absent, no drift sentinel runs.
  readonly drift?: DriftSentinel;
  // Runs the existing heal loop for one session. It must run no repair of its own.
  readonly heal: (sessionId: string) => Promise<HealAttemptResult>;
  readonly audit: (entry: AuditEntryInput) => void;
  readonly isStopping: () => boolean;
  // The events fabric (E19): the heal and escalation events. Absent, none is emitted.
  readonly events?: Pick<EventEmitter, "emit">;
  readonly healDeadlineMs?: number;
  readonly observeDeadlineMs?: number;
}

export interface HealthMonitor {
  // The metrics registry for the call sites of one session: the registry's own counts, and the session's SLI events recorded as well.
  metricsOf(sessionId: string): Metrics;
  // Records the result of one runner liveness probe of a session.
  recordProbe(sessionId: string, ok: boolean): void;
  // Records how long one start (an up that settled) of a session took.
  recordStart(sessionId: string, latencyMs: number): void;
  // Records one wedge fence of a session.
  recordWedge(sessionId: string): void;
  // Records whether the credential source answered one brokered request that policy admitted.
  recordBroker(sessionId: string, ok: boolean): void;
  // The additive status members for a session: absent until the job that produces them has judged it.
  summaryOf(sessionId: string): { readonly health?: HealthSummary; readonly drift?: DriftSummary };
  evaluate(): Promise<void>;
  observeDrift(): Promise<void>;
  stop(): void;
}

function codeOf(error: unknown): ErrorCode {
  return error instanceof RealmError ? error.code : "SCHEMA_INVALID";
}

const UNOBSERVED: ContainerObservation = { imageDigest: undefined, toolchainsLabel: undefined, hardeningFailures: undefined };

function driftedIds(report: DriftReport | undefined): readonly DriftDimensionId[] {
  return report === undefined ? [] : report.dimensions.filter((entry) => entry.status === "drifted").map((entry) => entry.id);
}

export function startHealthMonitor(deps: HealthMonitorDeps): HealthMonitor {
  const policy = healthPolicyOf(deps.policy);
  const recorder = new SliRecorder({ statusSlowMs: policy.targets.statusP95Ms, startSlowMs: policy.targets.startP95Ms });
  const monotonicMs = deps.monotonicMs ?? deps.nowMs;
  const governor = new HealGovernor(policy.heal, policy.windowMs);
  const scopes = new Map<string, Metrics>();
  const healthReports = new Map<string, HealthReport>();
  const driftReports = new Map<string, DriftReport>();
  // Sessions with a heal that has not settled.
  const healing = new Set<string>();
  const healDeadlineMs = deps.healDeadlineMs ?? HEAL_DEADLINE_MS;
  const observeDeadlineMs = deps.observeDeadlineMs ?? OBSERVE_DEADLINE_MS;
  const { logger, metrics } = deps;

  // The views of a session the daemon no longer holds. Its SLI history and heal budget stay until they age out of the window
  // (prune, in evaluate): a destroy or reap followed by a fresh up continues them, so the churn the caps bound cannot reset them.
  const forget = (sessionId: string): void => {
    scopes.delete(sessionId);
    healthReports.delete(sessionId);
    driftReports.delete(sessionId);
    metrics.forgetSession(sessionId);
  };

  // Drops what a session that is no longer held left behind.
  const sweep = (held: ReadonlySet<string>): void => {
    const known = new Set([...scopes.keys(), ...healthReports.keys(), ...driftReports.keys()]);
    for (const sessionId of known) {
      if (!held.has(sessionId)) {
        forget(sessionId);
      }
    }
  };

  // The audit pair of one attempt: admission before the loop, result after. A failed write is logged; a failed admission means the
  // attempt is not made.
  const auditHeal = (
    sessionId: string,
    correlationId: string,
    phase: "admission" | "result",
    outcome: "ok" | ErrorCode,
    receiptDigest?: string,
  ): boolean => {
    try {
      deps.audit({ sessionId, tool: "health.heal", outcome, phase, correlationId, ...(receiptDigest === undefined ? {} : { sha256: receiptDigest }) });
      return true;
    } catch (error: unknown) {
      logger.error("health.heal_unaudited", { sessionId, phase, code: codeOf(error) });
      return false;
    }
  };

  // Raises the escalation of a session once: an audit line, an event and an error log line. The governor latches it, so the
  // caller reaches here once per run of failures; the session then gets no further heal until its verdict is healthy.
  const escalate = (sessionId: string, reason: "repeat-failure" | "window-cap", report: HealthReport): void => {
    const correlationId = newCorrelationId();
    const attempts = governor.attemptsInWindow(sessionId, monotonicMs());
    try {
      deps.audit({ sessionId, tool: "health.escalate", outcome: "ok", correlationId });
    } catch (error: unknown) {
      logger.error("health.escalate_unaudited", { sessionId, code: codeOf(error) });
    }
    deps.events?.emit({
      name: "realm.health.escalated",
      sessionId,
      correlationId,
      payload: { reason, verdict: report.verdict, burnRate: report.burnRate, attempts },
    });
    logger.error("health.escalated", { sessionId, correlationId, reason, verdict: report.verdict, burnRate: report.burnRate, attempts });
  };

  // Closes one attempt: the receipt, its audit result line and event, and the governor's account of the result.
  const settle = (sessionId: string, correlationId: string, report: HealthReport, result: HealAttemptResult): void => {
    const attempt = governor.attemptsInWindow(sessionId, monotonicMs());
    const receipt = issueHealReceipt({
      sessionId,
      correlationId,
      outcome: result.outcome,
      healthy: result.healthy,
      verdict: report.verdict,
      burnRate: report.burnRate,
      rounds: result.rounds ?? 0,
      applied: result.applied ?? 0,
      remaining: result.remaining ?? [],
      attempt,
      at: new Date(deps.nowMs()).toISOString(),
    });
    auditHeal(sessionId, correlationId, "result", result.outcome, receipt.digest);
    deps.events?.emit({
      name: "realm.health.heal",
      sessionId,
      correlationId,
      payload: {
        outcome: receipt.outcome,
        healthy: receipt.healthy,
        verdict: receipt.verdict,
        burnRate: receipt.burnRate,
        rounds: receipt.rounds,
        applied: receipt.applied,
        remaining: receipt.remaining,
        attempt: receipt.attempt,
        digest: receipt.digest,
      },
    });
    if (governor.recordResult(sessionId, result.outcome === "ok" && result.healthy)) {
      escalate(sessionId, "repeat-failure", report);
    }
  };

  const attemptHeal = async (sessionId: string, report: HealthReport): Promise<void> => {
    const correlationId = newCorrelationId();
    if (!auditHeal(sessionId, correlationId, "admission", "ok")) {
      return;
    }
    governor.commit(sessionId, monotonicMs());
    metrics.recordHealAttempt(sessionId);
    logger.info("health.heal_begin", { sessionId, correlationId, attemptsInWindow: governor.attemptsInWindow(sessionId, monotonicMs()) });
    healing.add(sessionId);
    const running = deps.heal(sessionId);
    // The in-flight mark outlives a timed-out wait: it ends when the loop itself settles.
    void running.then(
      () => {
        healing.delete(sessionId);
      },
      () => {
        healing.delete(sessionId);
      },
    );
    let result: HealAttemptResult;
    try {
      result = await withTimeout(running, healDeadlineMs, "TOOL_TIMEOUT");
    } catch (error: unknown) {
      const code = codeOf(error);
      logger.warn("health.heal_failed", { sessionId, correlationId, code });
      settle(sessionId, correlationId, report, { outcome: code, healthy: false });
      return;
    }
    logger.info("health.heal_end", { sessionId, correlationId, outcome: result.outcome, healthy: result.healthy });
    settle(sessionId, correlationId, report, result);
  };

  const evaluateSession = async (session: MonitoredSession, now: number, wallNow: number): Promise<void> => {
    const { sessionId } = session;
    const report = evaluateHealth(recorder.samplesOf(sessionId, now, policy.windowMs), policy, now, wallNow);
    const previous = healthReports.get(sessionId);
    healthReports.set(sessionId, report);
    metrics.setSessionHealth(sessionId, report.verdict, report.burnRate);
    if (previous?.verdict !== report.verdict) {
      logger.info("health.verdict", { sessionId, from: previous?.verdict ?? null, to: report.verdict, burnRate: report.burnRate });
    }
    // Heal runs only against a session that is bound and settled: active, or in error with its binding kept. An unbound session has
    // no workspace to protect, and one that is connecting or stopping is already changing state.
    if (session.state === "unbound" || session.state === "connecting" || session.state === "stopping") {
      governor.reset(sessionId);
      if (report.verdict === "burning") {
        logger.info("health.heal_skipped", { sessionId, reason: session.state === "unbound" ? "unbound" : "transitioning" });
      }
      return;
    }
    const decision = governor.decide(sessionId, report.verdict, now);
    if (decision.action === "skip") {
      logger.info("health.heal_skipped", { sessionId, reason: decision.reason });
      // The cap is spent and the session still burns: the loop has had its attempts, so a person is told once.
      if (decision.reason === "window-cap" && governor.escalate(sessionId)) {
        escalate(sessionId, "window-cap", report);
      }
      return;
    }
    if (decision.action === "attempt") {
      if (healing.has(sessionId)) {
        logger.info("health.heal_skipped", { sessionId, reason: "in-flight" });
        return;
      }
      await attemptHeal(sessionId, report);
    }
  };

  let evaluating = false;
  const evaluate = async (): Promise<void> => {
    if (evaluating || deps.isStopping()) {
      return;
    }
    evaluating = true;
    try {
      const sessions = [...deps.sessions()].sort((left, right) => left.sessionId.localeCompare(right.sessionId));
      sweep(new Set(sessions.map((session) => session.sessionId)));
      const now = monotonicMs();
      const wallNow = deps.nowMs();
      recorder.prune(now, policy.windowMs);
      governor.prune(now);
      // Every verdict is published before any heal is waited for.
      const heals: Promise<void>[] = [];
      for (const session of sessions) {
        heals.push(evaluateSession(session, now, wallNow));
      }
      await Promise.all(heals);
    } finally {
      evaluating = false;
    }
  };

  const observeSession = async (sentinel: DriftSentinel, session: MonitoredSession, now: number): Promise<void> => {
    const { sessionId } = session;
    let container: ContainerObservation;
    try {
      container = await withTimeout(
        sentinel.observer.observe({ sessionId, workspaceRoot: session.workspaceRoot }),
        observeDeadlineMs,
        "TOOL_TIMEOUT",
      );
    } catch (error: unknown) {
      // What cannot be observed is reported drifted as unavailable, never assumed fine.
      logger.warn("drift.observe_failed", { sessionId, code: codeOf(error) });
      container = UNOBSERVED;
    }
    const report = evaluateDrift(sessionId, new Date(now).toISOString(), deps.driftIntervalMs, sentinel.baseline, {
      ...container,
      policyDigest: sentinel.policyDigestNow(),
    });
    const before = driftedIds(driftReports.get(sessionId));
    const after = driftedIds(report);
    driftReports.set(sessionId, report);
    try {
      (
        sentinel.persist ??
        ((value: DriftReport): void => {
          writeDriftReport(deps.stateDir, value);
        })
      )(report);
    } catch (error: unknown) {
      logger.warn("drift.persist_failed", { sessionId, code: codeOf(error) });
    }
    const started = after.filter((id) => !before.includes(id));
    const stopped = before.filter((id) => !after.includes(id));
    metrics.setSessionDrift(sessionId, after.length);
    metrics.recordDriftDetected(sessionId, started.length);
    const tools = [...started.map((id) => `drift.detected.${id}`), ...stopped.map((id) => `drift.cleared.${id}`)];
    for (const tool of tools) {
      try {
        deps.audit({ sessionId, tool, outcome: "ok", phase: "result", sha256: report.digest });
      } catch (error: unknown) {
        logger.error("drift.audit_failed", { sessionId, code: codeOf(error) });
      }
    }
    if (started.length > 0) {
      logger.warn("drift.detected", { sessionId, dimensions: started, digest: report.digest });
    }
    if (stopped.length > 0) {
      logger.info("drift.cleared", { sessionId, dimensions: stopped, digest: report.digest });
    }
  };

  let observing = false;
  const observeDrift = async (): Promise<void> => {
    const sentinel = deps.drift;
    if (sentinel === undefined || observing || deps.isStopping()) {
      return;
    }
    observing = true;
    try {
      const now = deps.nowMs();
      // Only an active session has a running environment to compare; the last report of any other stays as the record.
      const active = deps.sessions().filter((session) => session.state === "active");
      for (const session of [...active].sort((left, right) => left.sessionId.localeCompare(right.sessionId))) {
        await observeSession(sentinel, session, now);
      }
    } finally {
      observing = false;
    }
  };

  const contain = (job: () => Promise<void>, event: string): (() => void) => {
    return (): void => {
      job().catch((error: unknown) => {
        logger.error(event, { code: codeOf(error) });
      });
    };
  };
  const evaluateTimer = setInterval(contain(evaluate, "health.tick_failed"), deps.intervalMs);
  evaluateTimer.unref();
  const driftTimer = setInterval(contain(observeDrift, "drift.tick_failed"), deps.driftIntervalMs);
  driftTimer.unref();

  return {
    metricsOf(sessionId) {
      let scoped = scopes.get(sessionId);
      if (scoped === undefined) {
        scoped = scopeMetrics(metrics, recorder, sessionId, monotonicMs);
        scopes.set(sessionId, scoped);
      }
      return scoped;
    },
    recordProbe(sessionId, ok) {
      recorder.recordProbe(sessionId, monotonicMs(), ok);
    },
    recordStart(sessionId, latencyMs) {
      recorder.recordStart(sessionId, monotonicMs(), latencyMs);
    },
    recordWedge(sessionId) {
      recorder.recordWedge(sessionId, monotonicMs());
    },
    recordBroker(sessionId, ok) {
      recorder.recordBroker(sessionId, monotonicMs(), ok);
    },
    summaryOf(sessionId) {
      const health = healthReports.get(sessionId);
      const drift = driftReports.get(sessionId);
      return {
        ...(health === undefined ? {} : { health: healthSummaryOf(health) }),
        ...(drift === undefined ? {} : { drift: driftSummaryOf(drift) }),
      };
    },
    evaluate,
    observeDrift,
    stop() {
      clearInterval(evaluateTimer);
      clearInterval(driftTimer);
    },
  };
}
