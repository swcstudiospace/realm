// In-memory counters for the daemon control socket (OBS-03). No I/O and no throw: a listener on the
// lifecycle event bus must not throw, or the publisher would rethrow into a transition. Every key
// comes from a closed set, so a caller cannot grow the snapshot with a path, a session id, or free text.

import type { ErrorCode } from "../core/errors.js";
import { ERROR_CODES } from "../core/errors.js";
import type { State } from "../core/states.js";
import { STATES } from "../core/states.js";
import { CONTROL_METHODS, type ControlMethod } from "../daemon/channel.js";
import {
  isBootPhase,
  isBootReportHost,
  isBootTransport,
  type BootReportHost,
  type HostBootPhase,
  type HostBootTransport,
} from "../host/boot-report.js";

// The verdicts of a session health evaluation (Realm 20 E12), defined here so the metrics registry reaches no health module: the
// Omp extension closure loads this module (src/omp, src/host/attach.ts through src/daemon/client.ts).
const HEALTH_VERDICTS = ["healthy", "degraded", "burning"] as const;
export type HealthVerdict = (typeof HEALTH_VERDICTS)[number];

const METRICS_SCHEMA = 1;
export const BUCKET_UPPER_BOUNDS_MS = [5, 25, 100, 500, 2_000, 10_000, 60_000, 300_000] as const;
const TOOL_CALL_NAMES = ["exec", "run_code", "read", "write", "edit", "list", "status", "retry", "checkpoint_create", "checkpoint_restore", "checkpoint_list", "rollback", "heal", "skills_list", "skills_read", "lessons_search", "lessons_read", "kb_search", "unknown"] as const;
const TOOL_CALL_OUTCOMES = ["done", "refused", "failed"] as const;

export type LoggedToolName = (typeof TOOL_CALL_NAMES)[number];
export type ToolCallOutcome = (typeof TOOL_CALL_OUTCOMES)[number];
export const PROBE_FAILED_REASON = "probe failed";
export type HealthFailureCode = ErrorCode | typeof PROBE_FAILED_REASON;

export interface Timing {
  readonly count: number;
  readonly sumMs: number;
  readonly maxMs: number;
  readonly bucketUpperBoundsMs: readonly number[];
  readonly bucketCounts: readonly number[];
}

export interface ControlRequestCount {
  readonly method: ControlMethod;
  readonly count: number;
  readonly refused: number;
}

export interface ToolCallCount {
  readonly tool: LoggedToolName;
  readonly outcome: ToolCallOutcome;
  readonly code?: ErrorCode;
  readonly count: number;
}

export interface TransitionCount {
  readonly from: State;
  readonly to: State;
  readonly count: number;
}

export interface HealthProbeFailureCount {
  readonly code: HealthFailureCode;
  readonly count: number;
}

// Session-refresh counters (session-refresh contract): attempts counts begun refreshes
// (refresh.begin audit lines), success and failures count their outcomes (refresh.end audit
// lines). attempts minus success minus failures is the in-flight refresh count. Every key is
// a closed counter, so a caller cannot grow the snapshot.
export interface RefreshCounts {
  readonly attempts: number;
  readonly success: number;
  readonly failures: number;
}

// Session-revive counters (liveness contract, n2-1): the same closed shape as the refresh
// counters. attempts counts begun revives (revive.begin audit lines), success and failures
// count their outcomes (revive.end audit lines). A revive re-hydrates the runner in the
// session's recorded container; it never creates or replaces a container.
export interface ReviveCounts {
  readonly attempts: number;
  readonly success: number;
  readonly failures: number;
}

// Session-reconcile counters (SPE-51270): the same closed shape as the refresh and revive
// counters. attempts counts begun reconcile flights (reconcile.begin audit lines), success
// and failures count their outcomes (reconcile.end audit lines). A reconcile flight drives
// the controller's create for an error-state, containerless session until it recovers or
// its bounded retries are exhausted.
export interface ReconcileCounts {
  readonly attempts: number;
  readonly success: number;
  readonly failures: number;
}

// Session-lease counters (Realm 20 E5, SPE-51389): acquired, renewed and released count the lease control calls that
// succeeded; rejected counts calls refused by the fence (stale token, held, fenced, or an unreadable store); fenced counts
// sessions the wedge detector fenced; reaped and reapFailures count the reaps that completed and the attempts that failed.
export interface LeaseCounts {
  readonly acquired: number;
  readonly renewed: number;
  readonly released: number;
  readonly rejected: number;
  readonly fenced: number;
  readonly reaped: number;
  readonly reapFailures: number;
}

// Warm sandbox pool counters (Realm 20, E7): a closed set of monotonic counters, so a caller cannot grow the snapshot.
// fills and fillFailures count background replenishment writes and failed readiness probes; evictions count slots removed
// (a bound request at the cap, expiry, a smaller pool);
// adopted and reaped count what the startup adoption kept and removed. No path claims a slot, so there is no claims counter.
export interface WarmPoolCounts {
  readonly fills: number;
  readonly fillFailures: number;
  readonly evictions: number;
  readonly adopted: number;
  readonly reaped: number;
}

export type WarmPoolMetric = keyof WarmPoolCounts;

// One row per distinct (host, transport, phase, code) a host reported through host-boot. Self-reported labels (BOOT-06).
export interface HostBootCount {
  readonly hostId: BootReportHost;
  readonly transport: HostBootTransport;
  readonly phase: HostBootPhase;
  readonly code?: ErrorCode;
  readonly count: number;
}

// One row per session the daemon answered a status request for (SPE-51270): how many
// status replies it served, how many of them were slow — at or over STATUS_LATENCY_SLOW_MS,
// the control channel's status bound, so a slow reply is one clients never see — and the
// slowest reply observed. A session whose state dir taxes the status path (a large
// checkpoint tree) is visible here as a named row instead of a silent wedge.
export interface StatusLatencyCount {
  readonly sessionId: string;
  readonly calls: number;
  readonly slow: number;
  readonly maxMs: number;
}

// One row per session the health monitor has judged (Realm 20 E12): the verdict of its last evaluation, the burn rate behind it and
// the heal attempts the monitor has made for it. Bounded like statusLatency: one row per session, and the session count is the
// registry's.
export interface SessionHealthRow {
  readonly sessionId: string;
  readonly verdict: HealthVerdict;
  readonly burnRate: number;
  readonly healAttempts: number;
}

// One row per session the drift sentinel has observed (Realm 20 E11): whether its last report drifted, how many dimensions, and how
// many dimension drifts the sentinel has detected for it since the daemon started.
export interface SessionDriftRow {
  readonly sessionId: string;
  readonly drifted: boolean;
  readonly driftedDimensions: number;
  readonly detections: number;
}

// What recordHostBoot reads of a report. Strings, so a caller holding unchecked values cannot grow the snapshot.
export interface HostBootObservation {
  readonly hostId: string;
  readonly transport: string;
  readonly phase: string;
  readonly code: string | null;
  readonly durationMs: number;
}

export interface MetricsSnapshot {
  readonly schema: 1;
  readonly startedAt: string;
  readonly now: string;
  readonly uptimeMs: number;
  readonly controlRequests: readonly ControlRequestCount[];
  readonly toolCalls: readonly ToolCallCount[];
  readonly transitions: readonly TransitionCount[];
  // hostBoot and timings.hostBootMs are both present or both absent: a daemon older than the host-boot method emits neither.
  readonly hostBoot?: readonly HostBootCount[];
  // Per-session status latency rows (SPE-51270). Optional for the same reason as hostBoot:
  // an older daemon emits no statusLatency key.
  readonly statusLatency?: readonly StatusLatencyCount[];
  // Per-session health verdicts and drift reports (Realm 20 E12, E11). Optional for the same reason: an older daemon emits neither key.
  readonly sessionHealth?: readonly SessionHealthRow[];
  readonly sessionDrift?: readonly SessionDriftRow[];
  readonly timings: { readonly attachMs: Timing; readonly toolCallMs: Timing; readonly hostBootMs?: Timing };
  readonly healthProbeFailures: readonly HealthProbeFailureCount[];
  // Refresh outcome counters. Optional so a snapshot from an older daemon still validates;
  // a daemon that knows the contract always emits it (zeroed when no refresh ran).
  readonly refresh?: RefreshCounts;
  // Revive outcome counters and the heartbeat count (liveness contract, n2-1). Optional for
  // the same reason as refresh: an older daemon emits neither key.
  readonly revive?: ReviveCounts;
  // Reconcile outcome counters (SPE-51270). Optional for the same reason as revive: an
  // older daemon emits no reconcile key.
  readonly reconcile?: ReconcileCounts;
  // Session-lease counters (E5). Optional for the same reason as reconcile: an older daemon emits no leases key.
  readonly leases?: LeaseCounts;
  // Warm sandbox pool counters (Realm 20, E7). Optional for the same reason as reconcile: an older daemon emits no
  // warmPool key.
  readonly warmPool?: WarmPoolCounts;
  readonly heartbeats?: number;
  // Realm event fabric counters (Realm 20, E19): envelopes the sink took, and envelopes lost to a sink failure. Optional so a
  // snapshot from an older daemon still validates; a daemon that knows the contract always emits it.
  readonly events?: EventCounts;
  readonly logLinesDropped: number;
  // Lines a file sink refused or threw and that stderr received instead (owner ruling 2026-11-07, item 14).
  readonly logLinesFallback: number;
}

// How many events the fabric's sink took and how many it lost (E19). A drop never fails a tool call; this is where it shows.
export interface EventCounts {
  readonly emitted: number;
  readonly dropped: number;
}

export interface Metrics {
  recordControl(method: string, refused: boolean): void;
  recordTool(tool: string, outcome: string, durationMs: number, code?: string): void;
  recordTransition(from: string, to: string): void;
  recordAttach(durationMs: number): void;
  recordHostBoot(report: HostBootObservation): void;
  // Counts one answered status request for a session and folds its duration into the
  // session's statusLatency row (SPE-51270).
  recordStatusLatency(sessionId: string, durationMs: number): void;
  // Sets the verdict row of a session (Realm 20 E12). A verdict outside HEALTH_VERDICTS, or a burn rate that is not a finite
  // non-negative number, is ignored, mirroring the closed-vocabulary guards above.
  setSessionHealth(sessionId: string, verdict: string, burnRate: number): void;
  // Counts one heal attempt the health monitor made for a session that has a verdict row.
  recordHealAttempt(sessionId: string): void;
  // Sets the drift row of a session: the number of dimensions its last report found drifted (Realm 20 E11).
  setSessionDrift(sessionId: string, driftedDimensions: number): void;
  // Counts dimension drifts newly detected for a session that has a drift row.
  recordDriftDetected(sessionId: string, dimensions: number): void;
  // Drops the health and drift rows of a session the daemon no longer holds, so a stale verdict is never reported.
  forgetSession(sessionId: string): void;
  recordHealthProbeFailure(code: string): void;
  // Counts one begun session refresh (a refresh.begin audit line).
  recordRefreshAttempt(): void;
  // Counts one finished session refresh (a refresh.end audit line): "success" or "failure".
  // Any other outcome is ignored, mirroring the closed-vocabulary guards above.
  recordRefreshResult(outcome: string): void;
  // Counts one begun session revive (a revive.begin audit line).
  recordReviveAttempt(): void;
  // Counts one finished session revive (a revive.end audit line): "success" or "failure".
  // Any other outcome is ignored, mirroring the closed-vocabulary guards above.
  recordReviveResult(outcome: string): void;
  // Counts one begun session reconcile (a reconcile.begin audit line).
  recordReconcileAttempt(): void;
  // Counts one finished session reconcile (a reconcile.end audit line): "success" or "failure".
  // Any other outcome is ignored, mirroring the closed-vocabulary guards above.
  recordReconcileResult(outcome: string): void;
  // Counts one session-lease event (E5): acquired, renewed, released, rejected, fenced, reaped or reapFailed. Any other event is
  // ignored, mirroring the closed-vocabulary guards above.
  recordLease(event: string): void;
  // Counts one emitted heartbeat (a health.heartbeat log line).
  recordHeartbeat(): void;
  // Counts one event the fabric's sink took, and one it lost to a sink failure (E19).
  recordEventEmitted(): void;
  recordEventDropped(): void;
  // Adds n (default 1) to one warm pool counter (Realm 20, E7).
  recordWarmPool(metric: WarmPoolMetric, n?: number): void;
  setLogLinesDropped(count: number): void;
  setLogLinesFallback(count: number): void;
  snapshot(): MetricsSnapshot;
}

export interface MetricsOptions {
  readonly now: () => Date;
  readonly monotonicMs: () => number;
}

interface MutableTiming {
  count: number;
  sumMs: number;
  maxMs: number;
  bucketCounts: number[];
}

const METHODS: readonly string[] = CONTROL_METHODS;
const CODES: readonly string[] = ERROR_CODES;
const STATE_NAMES: readonly string[] = STATES;
// The most distinct hostBoot rows one daemon keeps. The key space is closed, so this bounds the snapshot, not honest traffic.
const MAX_HOST_BOOT_ROWS = 256;
// The most distinct statusLatency rows one daemon keeps: one per session, and the session
// count is the registry's, so this bounds the snapshot, not honest traffic.
const MAX_STATUS_LATENCY_ROWS = 256;
// The most distinct sessionHealth and sessionDrift rows one daemon keeps each, bounded the same way.
const MAX_SESSION_ROWS = 256;
// A status reply at or over this many milliseconds is slow: it is the control channel's
// status bound (CONTROL_TIMEOUT_MS.status in src/daemon/channel.ts), so a slow reply is
// one the client has already given up on.
const STATUS_LATENCY_SLOW_MS = 5_000;
// The phases whose duration is a boot cost (the others are events after a boot).
const TIMED_BOOT_PHASES: readonly string[] = ["attached", "refused", "failed"];

function isMethod(value: string): value is ControlMethod {
  return METHODS.includes(value);
}

function isCode(value: string): value is ErrorCode {
  return CODES.includes(value);
}

function isHealthCode(value: string): value is HealthFailureCode {
  return value === PROBE_FAILED_REASON || isCode(value);
}

function isVerdict(value: string): value is HealthVerdict {
  return (HEALTH_VERDICTS as readonly string[]).includes(value);
}

function isSessionKey(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

function isState(value: string): value is State {
  return STATE_NAMES.includes(value);
}

function isTool(value: string): value is LoggedToolName {
  return (TOOL_CALL_NAMES as readonly string[]).includes(value);
}

function isOutcome(value: string): value is ToolCallOutcome {
  return (TOOL_CALL_OUTCOMES as readonly string[]).includes(value);
}

function emptyTiming(): MutableTiming {
  return { count: 0, sumMs: 0, maxMs: 0, bucketCounts: BUCKET_UPPER_BOUNDS_MS.map(() => 0).concat(0) };
}

function finiteMs(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function observe(timing: MutableTiming, durationMs: number): void {
  const ms = finiteMs(durationMs);
  timing.count += 1;
  timing.sumMs += ms;
  if (ms > timing.maxMs) {
    timing.maxMs = ms;
  }
  for (let index = 0; index < BUCKET_UPPER_BOUNDS_MS.length; index += 1) {
    const bound = BUCKET_UPPER_BOUNDS_MS[index];
    if (bound !== undefined && ms <= bound) {
      const bucket = timing.bucketCounts[index];
      if (bucket !== undefined) {
        timing.bucketCounts[index] = bucket + 1;
      }
      return;
    }
  }
  const overflow = timing.bucketCounts[BUCKET_UPPER_BOUNDS_MS.length];
  if (overflow !== undefined) {
    timing.bucketCounts[BUCKET_UPPER_BOUNDS_MS.length] = overflow + 1;
  }
}

function freezeTiming(timing: MutableTiming): Timing {
  return {
    count: timing.count,
    sumMs: timing.sumMs,
    maxMs: timing.maxMs,
    bucketUpperBoundsMs: BUCKET_UPPER_BOUNDS_MS,
    bucketCounts: [...timing.bucketCounts],
  };
}

export function createMetrics(options: MetricsOptions): Metrics {
  const started = options.now();
  const startedMono = finiteMs(options.monotonicMs());
  const control = new Map<ControlMethod, { count: number; refused: number }>();
  const tools = new Map<string, { tool: LoggedToolName; outcome: ToolCallOutcome; code?: ErrorCode; count: number }>();
  const transitions = new Map<string, { from: State; to: State; count: number }>();
  const health = new Map<HealthFailureCode, number>();
  const hostBoot = new Map<string, { hostId: BootReportHost; transport: HostBootTransport; phase: HostBootPhase; code?: ErrorCode; count: number }>();
  const statusLatency = new Map<string, { sessionId: string; calls: number; slow: number; maxMs: number }>();
  const sessionHealth = new Map<string, { verdict: HealthVerdict; burnRate: number; healAttempts: number }>();
  const sessionDrift = new Map<string, { drifted: boolean; driftedDimensions: number; detections: number }>();
  const attachMs = emptyTiming();
  const hostBootMs = emptyTiming();
  const toolCallMs = emptyTiming();
  let logLinesDropped = 0;
  let logLinesFallback = 0;
  const refresh: { attempts: number; success: number; failures: number } = { attempts: 0, success: 0, failures: 0 };
  const revive: { attempts: number; success: number; failures: number } = { attempts: 0, success: 0, failures: 0 };
  const reconcile: { attempts: number; success: number; failures: number } = { attempts: 0, success: 0, failures: 0 };
  const leases = { acquired: 0, renewed: 0, released: 0, rejected: 0, fenced: 0, reaped: 0, reapFailures: 0 };
  const warmPool = { fills: 0, fillFailures: 0, evictions: 0, adopted: 0, reaped: 0 };
  let heartbeats = 0;
  const events = { emitted: 0, dropped: 0 };

  return {
    recordWarmPool(metric, n = 1) {
      if (Number.isSafeInteger(n) && n > 0) {
        warmPool[metric] += n;
      }
    },
    recordControl(method, refused) {
      if (!isMethod(method)) {
        return;
      }
      const row = control.get(method) ?? { count: 0, refused: 0 };
      row.count += 1;
      if (refused) {
        row.refused += 1;
      }
      control.set(method, row);
    },
    recordTool(tool, outcome, durationMs, code) {
      if (!isOutcome(outcome)) {
        return;
      }
      const name: LoggedToolName = isTool(tool) ? tool : "unknown";
      const catalogue = code !== undefined && isCode(code) ? code : undefined;
      const key = `${name}\u0000${outcome}\u0000${catalogue ?? ""}`;
      const row = tools.get(key) ?? { tool: name, outcome, ...(catalogue === undefined ? {} : { code: catalogue }), count: 0 };
      row.count += 1;
      tools.set(key, row);
      observe(toolCallMs, durationMs);
    },
    recordTransition(from, to) {
      if (!isState(from) || !isState(to)) {
        return;
      }
      const key = `${from}\u0000${to}`;
      const row = transitions.get(key) ?? { from, to, count: 0 };
      row.count += 1;
      transitions.set(key, row);
    },
    recordAttach(durationMs) {
      observe(attachMs, durationMs);
    },
    recordHostBoot(report) {
      const { hostId, transport, phase, code } = report;
      if (!isBootReportHost(hostId) || !isBootTransport(transport) || !isBootPhase(phase)) {
        return;
      }
      if (code !== null && !isCode(code)) {
        return;
      }
      const catalogue = code ?? undefined;
      const key = `${hostId}\u0000${transport}\u0000${phase}\u0000${catalogue ?? ""}`;
      const existing = hostBoot.get(key);
      if (existing !== undefined) {
        existing.count += 1;
      } else if (hostBoot.size < MAX_HOST_BOOT_ROWS) {
        hostBoot.set(key, { hostId, transport, phase, ...(catalogue === undefined ? {} : { code: catalogue }), count: 1 });
      }
      if (TIMED_BOOT_PHASES.includes(phase)) {
        observe(hostBootMs, report.durationMs);
      }
    },
    recordStatusLatency(sessionId, durationMs) {
      if (typeof sessionId !== "string" || sessionId.length === 0 || sessionId.length > 128 || !isFiniteNumber(durationMs) || durationMs < 0) {
        return;
      }
      const existing = statusLatency.get(sessionId);
      if (existing !== undefined) {
        existing.calls += 1;
        if (durationMs >= STATUS_LATENCY_SLOW_MS) {
          existing.slow += 1;
        }
        existing.maxMs = Math.max(existing.maxMs, durationMs);
      } else if (statusLatency.size < MAX_STATUS_LATENCY_ROWS) {
        statusLatency.set(sessionId, {
          sessionId,
          calls: 1,
          slow: durationMs >= STATUS_LATENCY_SLOW_MS ? 1 : 0,
          maxMs: durationMs,
        });
      }
    },
    setSessionHealth(sessionId, verdict, burnRate) {
      if (!isSessionKey(sessionId) || !isVerdict(verdict) || !isFiniteNumber(burnRate) || burnRate < 0) {
        return;
      }
      const existing = sessionHealth.get(sessionId);
      if (existing !== undefined) {
        existing.verdict = verdict;
        existing.burnRate = burnRate;
      } else if (sessionHealth.size < MAX_SESSION_ROWS) {
        sessionHealth.set(sessionId, { verdict, burnRate, healAttempts: 0 });
      }
    },
    recordHealAttempt(sessionId) {
      const row = sessionHealth.get(sessionId);
      if (row !== undefined) {
        row.healAttempts += 1;
      }
    },
    setSessionDrift(sessionId, driftedDimensions) {
      if (!isSessionKey(sessionId) || !Number.isInteger(driftedDimensions) || driftedDimensions < 0) {
        return;
      }
      const existing = sessionDrift.get(sessionId);
      if (existing !== undefined) {
        existing.drifted = driftedDimensions > 0;
        existing.driftedDimensions = driftedDimensions;
      } else if (sessionDrift.size < MAX_SESSION_ROWS) {
        sessionDrift.set(sessionId, { drifted: driftedDimensions > 0, driftedDimensions, detections: 0 });
      }
    },
    recordDriftDetected(sessionId, dimensions) {
      const row = sessionDrift.get(sessionId);
      if (row !== undefined && Number.isInteger(dimensions) && dimensions > 0) {
        row.detections += dimensions;
      }
    },
    forgetSession(sessionId) {
      sessionHealth.delete(sessionId);
      sessionDrift.delete(sessionId);
    },
    recordHealthProbeFailure(code) {
      if (!isHealthCode(code)) {
        return;
      }
      health.set(code, (health.get(code) ?? 0) + 1);
    },
    recordRefreshAttempt() {
      refresh.attempts += 1;
    },
    recordRefreshResult(outcome) {
      if (outcome === "success") {
        refresh.success += 1;
      } else if (outcome === "failure") {
        refresh.failures += 1;
      }
    },
    recordReviveAttempt() {
      revive.attempts += 1;
    },
    recordReviveResult(outcome) {
      if (outcome === "success") {
        revive.success += 1;
      } else if (outcome === "failure") {
        revive.failures += 1;
      }
    },
    recordReconcileAttempt() {
      reconcile.attempts += 1;
    },
    recordReconcileResult(outcome) {
      if (outcome === "success") {
        reconcile.success += 1;
      } else if (outcome === "failure") {
        reconcile.failures += 1;
      }
    },
    recordLease(event) {
      switch (event) {
        case "acquired":
        case "renewed":
        case "released":
        case "rejected":
        case "fenced":
        case "reaped":
          leases[event] += 1;
          break;
        case "reapFailed":
          leases.reapFailures += 1;
          break;
        default:
          break;
      }
    },
    recordHeartbeat() {
      heartbeats += 1;
    },
    recordEventEmitted() {
      events.emitted += 1;
    },
    recordEventDropped() {
      events.dropped += 1;
    },
    setLogLinesDropped(count) {
      logLinesDropped = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : logLinesDropped;
    },
    setLogLinesFallback(count) {
      logLinesFallback = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : logLinesFallback;
    },
    snapshot() {
      const at = options.now();
      return {
        schema: METRICS_SCHEMA,
        startedAt: started.toISOString(),
        now: at.toISOString(),
        uptimeMs: Math.round(finiteMs(options.monotonicMs()) - startedMono),
        controlRequests: [...control.entries()]
          .sort((left, right) => left[0].localeCompare(right[0]))
          .map(([method, row]) => ({ method, count: row.count, refused: row.refused })),
        toolCalls: [...tools.values()].sort((left, right) => {
          const byTool = left.tool.localeCompare(right.tool);
          if (byTool !== 0) {
            return byTool;
          }
          const byOutcome = left.outcome.localeCompare(right.outcome);
          return byOutcome !== 0 ? byOutcome : (left.code ?? "").localeCompare(right.code ?? "");
        }).map((row) => ({ ...row })),
        transitions: [...transitions.values()].sort((left, right) => {
          const byFrom = left.from.localeCompare(right.from);
          return byFrom !== 0 ? byFrom : left.to.localeCompare(right.to);
        }).map((row) => ({ ...row })),
        hostBoot: [...hostBoot.values()]
          .sort((left, right) => {
            const byHost = left.hostId.localeCompare(right.hostId);
            if (byHost !== 0) {
              return byHost;
            }
            const byTransport = left.transport.localeCompare(right.transport);
            if (byTransport !== 0) {
              return byTransport;
            }
            const byPhase = left.phase.localeCompare(right.phase);
            return byPhase !== 0 ? byPhase : (left.code ?? "").localeCompare(right.code ?? "");
          })
          .map((row) => ({ ...row })),
        statusLatency: [...statusLatency.values()]
          .sort((left, right) => left.sessionId.localeCompare(right.sessionId))
          .map((row) => ({ ...row })),
        sessionHealth: [...sessionHealth.entries()]
          .sort((left, right) => left[0].localeCompare(right[0]))
          .map(([sessionId, row]) => ({ sessionId, ...row })),
        sessionDrift: [...sessionDrift.entries()]
          .sort((left, right) => left[0].localeCompare(right[0]))
          .map(([sessionId, row]) => ({ sessionId, ...row })),
        timings: { attachMs: freezeTiming(attachMs), toolCallMs: freezeTiming(toolCallMs), hostBootMs: freezeTiming(hostBootMs) },
        healthProbeFailures: [...health.entries()]
          .sort((left, right) => left[0].localeCompare(right[0]))
          .map(([code, count]) => ({ code, count })),
        refresh: { ...refresh },
        revive: { ...revive },
        warmPool: { ...warmPool },
        reconcile: { ...reconcile },
        leases: { ...leases },
        heartbeats,
        events: { ...events },
        logLinesDropped,
        logLinesFallback,
      };
    },
  };
}

const SNAPSHOT_KEYS = [
  "schema",
  "startedAt",
  "now",
  "uptimeMs",
  "controlRequests",
  "toolCalls",
  "transitions",
  "timings",
  "healthProbeFailures",
  "logLinesDropped",
  "logLinesFallback",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function keysMatch(value: Record<string, unknown>, allowed: readonly string[], required: readonly string[]): boolean {
  const present = Object.keys(value);
  return present.every((key) => allowed.includes(key)) && required.every((key) => present.includes(key));
}

function isTiming(value: unknown): boolean {
  if (!isRecord(value) || !keysMatch(value, ["count", "sumMs", "maxMs", "bucketUpperBoundsMs", "bucketCounts"], ["count", "sumMs", "maxMs", "bucketUpperBoundsMs", "bucketCounts"])) {
    return false;
  }
  const bounds = value["bucketUpperBoundsMs"];
  const counts = value["bucketCounts"];
  return (
    isFiniteNumber(value["count"]) &&
    isFiniteNumber(value["sumMs"]) &&
    isFiniteNumber(value["maxMs"]) &&
    Array.isArray(bounds) &&
    Array.isArray(counts) &&
    bounds.length === BUCKET_UPPER_BOUNDS_MS.length &&
    counts.length === BUCKET_UPPER_BOUNDS_MS.length + 1 &&
    bounds.every((bound, index) => bound === BUCKET_UPPER_BOUNDS_MS[index]) &&
    counts.every((count) => isFiniteNumber(count))
  );
}

export function isMetricsSnapshot(value: unknown): value is MetricsSnapshot {
  if (!isRecord(value) || !keysMatch(value, [...SNAPSHOT_KEYS, "hostBoot", "statusLatency", "sessionHealth", "sessionDrift", "refresh", "revive", "reconcile", "leases", "warmPool", "heartbeats", "events"], SNAPSHOT_KEYS) || value["schema"] !== 1) {
    return false;
  }
  const timings = value["timings"];
  if (
    typeof value["startedAt"] !== "string" ||
    typeof value["now"] !== "string" ||
    !isFiniteNumber(value["uptimeMs"]) ||
    !isFiniteNumber(value["logLinesDropped"]) ||
    !isFiniteNumber(value["logLinesFallback"]) ||
    !Array.isArray(value["controlRequests"]) ||
    !Array.isArray(value["toolCalls"]) ||
    !Array.isArray(value["transitions"]) ||
    !Array.isArray(value["healthProbeFailures"]) ||
    !isRecord(timings) ||
    !keysMatch(timings, ["attachMs", "toolCallMs", "hostBootMs"], ["attachMs", "toolCallMs"]) ||
    !isTiming(timings["attachMs"]) ||
    !isTiming(timings["toolCallMs"])
  ) {
    return false;
  }
  // The host-boot pair is all or nothing: a snapshot from an older daemon carries neither.
  const hostBootRows = value["hostBoot"];
  if (("hostBoot" in value) !== ("hostBootMs" in timings)) {
    return false;
  }
  if (
    "hostBoot" in value &&
    (!Array.isArray(hostBootRows) || !hostBootRows.every((row) => isHostBootRow(row)) || !isTiming(timings["hostBootMs"]))
  ) {
    return false;
  }
  // Status latency rows are standalone-optional the same way as the counters below.
  if ("statusLatency" in value && (!Array.isArray(value["statusLatency"]) || !value["statusLatency"].every((row) => isStatusLatencyRow(row)))) {
    return false;
  }
  // The per-session health and drift rows are standalone-optional the same way.
  if ("sessionHealth" in value && (!Array.isArray(value["sessionHealth"]) || !value["sessionHealth"].every((row) => isSessionHealthRow(row)))) {
    return false;
  }
  if ("sessionDrift" in value && (!Array.isArray(value["sessionDrift"]) || !value["sessionDrift"].every((row) => isSessionDriftRow(row)))) {
    return false;
  }
  // Refresh counters are standalone-optional: an older daemon emits no refresh key, and a
  // newer one always emits all three closed counters.
  if ("refresh" in value && !isRefreshCounts(value["refresh"])) {
    return false;
  }
  // The warm pool counters are standalone-optional the same way.
  if ("warmPool" in value && !isWarmPoolCounts(value["warmPool"])) {
    return false;
  }
  // Revive counters and the heartbeat count are standalone-optional the same way.
  if ("revive" in value && !isReviveCounts(value["revive"])) {
    return false;
  }
  // Event fabric counters are standalone-optional the same way.
  if ("events" in value && !isEventCounts(value["events"])) {
    return false;
  }
  // Reconcile counters are standalone-optional the same way.
  if ("reconcile" in value && !isReconcileCounts(value["reconcile"])) {
    return false;
  }
  // Lease counters are standalone-optional the same way.
  if ("leases" in value && !isLeaseCounts(value["leases"])) {
    return false;
  }
  if ("heartbeats" in value && !isFiniteNumber(value["heartbeats"])) {
    return false;
  }
  return (
    value["controlRequests"].every((row) => isControlRow(row)) &&
    value["toolCalls"].every((row) => isToolRow(row)) &&
    value["transitions"].every((row) => isTransitionRow(row)) &&
    value["healthProbeFailures"].every((row) => isHealthRow(row))
  );
}

function isControlRow(value: unknown): boolean {
  return (
    isRecord(value) &&
    keysMatch(value, ["method", "count", "refused"], ["method", "count", "refused"]) &&
    typeof value["method"] === "string" &&
    METHODS.includes(value["method"]) &&
    isFiniteNumber(value["count"]) &&
    isFiniteNumber(value["refused"])
  );
}

function isToolRow(value: unknown): boolean {
  if (!isRecord(value) || !keysMatch(value, ["tool", "outcome", "code", "count"], ["tool", "outcome", "count"])) {
    return false;
  }
  const code = value["code"];
  return (
    typeof value["tool"] === "string" &&
    isTool(value["tool"]) &&
    typeof value["outcome"] === "string" &&
    isOutcome(value["outcome"]) &&
    isFiniteNumber(value["count"]) &&
    (code === undefined || (typeof code === "string" && isCode(code)))
  );
}

function isTransitionRow(value: unknown): boolean {
  return (
    isRecord(value) &&
    keysMatch(value, ["from", "to", "count"], ["from", "to", "count"]) &&
    typeof value["from"] === "string" &&
    isState(value["from"]) &&
    typeof value["to"] === "string" &&
    isState(value["to"]) &&
    isFiniteNumber(value["count"])
  );
}

function isHealthRow(value: unknown): boolean {
  return (
    isRecord(value) &&
    keysMatch(value, ["code", "count"], ["code", "count"]) &&
    typeof value["code"] === "string" &&
    isHealthCode(value["code"]) &&
    isFiniteNumber(value["count"])
  );
}

function isRefreshCounts(value: unknown): value is RefreshCounts {
  return (
    isRecord(value) &&
    keysMatch(value, ["attempts", "success", "failures"], ["attempts", "success", "failures"]) &&
    isFiniteNumber(value["attempts"]) &&
    isFiniteNumber(value["success"]) &&
    isFiniteNumber(value["failures"])
  );
}

function isReviveCounts(value: unknown): value is ReviveCounts {
  return (
    isRecord(value) &&
    keysMatch(value, ["attempts", "success", "failures"], ["attempts", "success", "failures"]) &&
    isFiniteNumber(value["attempts"]) &&
    isFiniteNumber(value["success"]) &&
    isFiniteNumber(value["failures"])
  );
}

const WARM_POOL_KEYS: readonly string[] = ["fills", "fillFailures", "evictions", "adopted", "reaped"];
// A daemon released before the claim path was removed still emits an always-zero claims counter: accepted, never required.
const WARM_POOL_ALLOWED_KEYS: readonly string[] = [...WARM_POOL_KEYS, "claims"];

function isWarmPoolCounts(value: unknown): value is WarmPoolCounts {
  return (
    isRecord(value) &&
    keysMatch(value, WARM_POOL_ALLOWED_KEYS, WARM_POOL_KEYS) &&
    WARM_POOL_ALLOWED_KEYS.every((key) => !(key in value) || isFiniteNumber(value[key]))
  );
}

function isReconcileCounts(value: unknown): value is ReconcileCounts {
  return (
    isRecord(value) &&
    keysMatch(value, ["attempts", "success", "failures"], ["attempts", "success", "failures"]) &&
    isFiniteNumber(value["attempts"]) &&
    isFiniteNumber(value["success"]) &&
    isFiniteNumber(value["failures"])
  );
}

function isEventCounts(value: unknown): value is EventCounts {
  return (
    isRecord(value) &&
    keysMatch(value, ["emitted", "dropped"], ["emitted", "dropped"]) &&
    isFiniteNumber(value["emitted"]) &&
    isFiniteNumber(value["dropped"])
  );
}

const LEASE_COUNT_KEYS = ["acquired", "renewed", "released", "rejected", "fenced", "reaped", "reapFailures"];

function isLeaseCounts(value: unknown): value is LeaseCounts {
  return isRecord(value) && keysMatch(value, LEASE_COUNT_KEYS, LEASE_COUNT_KEYS) && LEASE_COUNT_KEYS.every((key) => isFiniteNumber(value[key]));
}

function isStatusLatencyRow(value: unknown): value is StatusLatencyCount {
  return (
    isRecord(value) &&
    keysMatch(value, ["sessionId", "calls", "slow", "maxMs"], ["sessionId", "calls", "slow", "maxMs"]) &&
    typeof value["sessionId"] === "string" &&
    isFiniteNumber(value["calls"]) &&
    isFiniteNumber(value["slow"]) &&
    isFiniteNumber(value["maxMs"])
  );
}

function isSessionHealthRow(value: unknown): value is SessionHealthRow {
  return (
    isRecord(value) &&
    keysMatch(value, ["sessionId", "verdict", "burnRate", "healAttempts"], ["sessionId", "verdict", "burnRate", "healAttempts"]) &&
    isSessionKey(value["sessionId"]) &&
    typeof value["verdict"] === "string" &&
    isVerdict(value["verdict"]) &&
    isFiniteNumber(value["burnRate"]) &&
    isFiniteNumber(value["healAttempts"])
  );
}

function isSessionDriftRow(value: unknown): value is SessionDriftRow {
  return (
    isRecord(value) &&
    keysMatch(value, ["sessionId", "drifted", "driftedDimensions", "detections"], ["sessionId", "drifted", "driftedDimensions", "detections"]) &&
    isSessionKey(value["sessionId"]) &&
    typeof value["drifted"] === "boolean" &&
    isFiniteNumber(value["driftedDimensions"]) &&
    isFiniteNumber(value["detections"])
  );
}

function isHostBootRow(value: unknown): boolean {
  if (!isRecord(value) || !keysMatch(value, ["hostId", "transport", "phase", "code", "count"], ["hostId", "transport", "phase", "count"])) {
    return false;
  }
  const code = value["code"];
  return (
    isBootReportHost(value["hostId"]) &&
    isBootTransport(value["transport"]) &&
    isBootPhase(value["phase"]) &&
    isFiniteNumber(value["count"]) &&
    (code === undefined || (typeof code === "string" && isCode(code)))
  );
}
