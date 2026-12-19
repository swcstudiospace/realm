// The per-session event store behind the health SLIs (Realm 20 E12), and the metrics scope that fills it. The daemon already counts
// these events in its global metrics; the SLIs need them per session and with a time, so the same call sites are scoped to the
// session they belong to (scopeMetrics) and record here as well. Nothing is invented: a status latency, an exec outcome, a liveness
// probe result and a recovery begun are exactly the events the metrics registry receives.
//
// Memory is bounded: each of the four event lists of a session keeps its newest MAX_EVENTS entries, and a session's lists are dropped
// when the daemon forgets the session.

import type { Metrics } from "../observe/metrics.js";
import type { OutcomeSample, SliSamples, StatusSample } from "./slo.js";

// The most events one list keeps for one session.
const MAX_EVENTS = 4096;

// The refusal codes that are a service fault, not a policy answer. A refused exec with one of these is a failed call for the SLI; a
// refusal for any other reason (policy, path, shell, egress, schema, lock) is the system working as configured and is not counted.
const SERVICE_FAULT_CODES: readonly string[] = [
  "TOOL_TIMEOUT",
  "AGENTOS_CRASH_LOOP",
  "AGENTOS_STOP_FAILED",
  "OPENSHELL_START_FAILED",
  "PODMAN_MACHINE_DOWN",
  "AUDIT_WRITE_FAILED",
];
const EXEC_TOOLS: readonly string[] = ["exec", "run_code"];

interface SessionEvents {
  status: StatusSample[];
  exec: OutcomeSample[];
  probe: OutcomeSample[];
  recoveries: number[];
}

function push<T>(list: T[], entry: T): void {
  list.push(entry);
  if (list.length > MAX_EVENTS) {
    list.splice(0, list.length - MAX_EVENTS);
  }
}

export class SliRecorder {
  readonly #sessions = new Map<string, SessionEvents>();

  #eventsOf(sessionId: string): SessionEvents {
    let events = this.#sessions.get(sessionId);
    if (events === undefined) {
      events = { status: [], exec: [], probe: [], recoveries: [] };
      this.#sessions.set(sessionId, events);
    }
    return events;
  }

  recordStatus(sessionId: string, atMs: number, latencyMs: number): void {
    push(this.#eventsOf(sessionId).status, { atMs, latencyMs });
  }

  recordExec(sessionId: string, atMs: number, ok: boolean): void {
    push(this.#eventsOf(sessionId).exec, { atMs, ok });
  }

  recordProbe(sessionId: string, atMs: number, ok: boolean): void {
    push(this.#eventsOf(sessionId).probe, { atMs, ok });
  }

  recordRecovery(sessionId: string, atMs: number): void {
    push(this.#eventsOf(sessionId).recoveries, atMs);
  }

  // The events of a session, with those older than the window dropped for good: a later read never needs them, and the evaluator
  // filters by the window again, so a read at an earlier time than the last is still judged correctly.
  samplesOf(sessionId: string, nowMs: number, windowMs: number): SliSamples {
    const events = this.#sessions.get(sessionId);
    if (events === undefined) {
      return { status: [], exec: [], probe: [], recoveries: [] };
    }
    const floor = nowMs - windowMs;
    events.status = events.status.filter((sample) => sample.atMs > floor);
    events.exec = events.exec.filter((sample) => sample.atMs > floor);
    events.probe = events.probe.filter((sample) => sample.atMs > floor);
    events.recoveries = events.recoveries.filter((atMs) => atMs > floor);
    return { status: [...events.status], exec: [...events.exec], probe: [...events.probe], recoveries: [...events.recoveries] };
  }

  forget(sessionId: string): void {
    this.#sessions.delete(sessionId);
  }

  sessionIds(): readonly string[] {
    return [...this.#sessions.keys()].sort();
  }
}

// The metrics registry the session's own call sites record into, with the same events recorded per session in the SLI store. Every
// other method is the registry's own, so a scope changes nothing the registry counts.
export function scopeMetrics(metrics: Metrics, recorder: SliRecorder, sessionId: string, nowMs: () => number): Metrics {
  return {
    ...metrics,
    recordTool(tool, outcome, durationMs, code) {
      metrics.recordTool(tool, outcome, durationMs, code);
      if (!EXEC_TOOLS.includes(tool)) {
        return;
      }
      if (outcome === "done") {
        recorder.recordExec(sessionId, nowMs(), true);
      } else if (outcome === "failed" || (outcome === "refused" && code !== undefined && SERVICE_FAULT_CODES.includes(code))) {
        recorder.recordExec(sessionId, nowMs(), false);
      }
    },
    recordStatusLatency(id, durationMs) {
      metrics.recordStatusLatency(id, durationMs);
      recorder.recordStatus(sessionId, nowMs(), durationMs);
    },
    recordRefreshAttempt() {
      metrics.recordRefreshAttempt();
      recorder.recordRecovery(sessionId, nowMs());
    },
    recordReviveAttempt() {
      metrics.recordReviveAttempt();
      recorder.recordRecovery(sessionId, nowMs());
    },
    recordReconcileAttempt() {
      metrics.recordReconcileAttempt();
      recorder.recordRecovery(sessionId, nowMs());
    },
  };
}
