// The per-session event store behind the health SLIs (Realm 20 E12), and the metrics scope that fills it. The daemon already counts
// these events in its global metrics; the SLIs need them per session and with a time, so the same call sites are scoped to the
// session they belong to (scopeMetrics) and record here as well. Nothing is invented: a status latency, an exec outcome, a liveness
// probe result and a recovery begun are exactly the events the metrics registry receives.
//
// Memory is bounded by the window, not by a count that a flood of good events could use to push the bad ones out: events older than
// the window are dropped (prune, samplesOf), and a list that outgrows MAX_EVENTS is thinned, never truncated at its oldest end:
// every second event of its older half is dropped, counting the events that burn (a failed call, a slow reply) apart from the
// rest, so both thin at the same rate and the ratios survive a flood, and the oldest of each kind always stays, so a failure
// inside the window cannot be evicted by volume. Wedges and recoveries are judged by their number, so they are never thinned:
// their lists are cut at twice the bound, the last resort. Times are the caller's monotonic clock (a wall clock that steps would
// hide or erase history), and a session's events outlive the session's registry entry until they age out of the window, so a
// destroy and a fresh up do not start with a clean slate.

import type { Metrics } from "../observe/metrics.js";
import type { OutcomeSample, SliSamples, StatusSample } from "./slo.js";

// The most events one list keeps before it is thinned.
const MAX_EVENTS = 4096;

// The refusal codes that are a service fault, not a policy answer. A refused exec with one of these is a failed call for the SLI; a
// refusal for any other reason (policy, path, shell, egress, schema, lock) is the system working as configured and is not counted.
// TOOL_TIMEOUT is deliberately not one: an exec that outlives its deadline is the user's long build or test as often as a stalled
// service, and the call site cannot tell them apart, so booking it as a fault made five slow builds a burn. A stalled runner shows
// as failed probes, recoveries and wedge fences instead.
const SERVICE_FAULT_CODES: readonly string[] = [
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
  start: StatusSample[];
  wedges: number[];
  broker: OutcomeSample[];
}

// The latency above which a status reply or a start is a slow one, so it is kept when a list is thinned.
export interface SliRecorderOptions {
  readonly statusSlowMs?: number;
  readonly startSlowMs?: number;
  // Test seam: the bound a list is thinned at. Production uses MAX_EVENTS.
  readonly maxEvents?: number;
}

const DEFAULT_STATUS_SLOW_MS = 2000;
const DEFAULT_START_SLOW_MS = 60_000;

// Thins an oversized list of ratio events as the header says. burns marks the events the ratio counts as bad.
function thin<T>(list: T[], burns: (entry: T) => boolean, max: number): void {
  if (list.length <= max) {
    return;
  }
  const half = Math.floor(list.length / 2);
  let dropBad = true;
  let dropGood = true;
  let kept = 0;
  for (let index = 0; index < list.length; index += 1) {
    const entry = list[index] as T;
    if (index < half) {
      const drop = burns(entry) ? (dropBad = !dropBad) : (dropGood = !dropGood);
      if (drop) {
        continue;
      }
    }
    list[kept] = entry;
    kept += 1;
  }
  list.length = kept;
}

// Cuts a list whose length is its measure at twice the bound, oldest first.
function cap(list: unknown[], max: number): void {
  if (list.length > 2 * max) {
    list.splice(0, list.length - 2 * max);
  }
}

function emptyEvents(): SessionEvents {
  return { status: [], exec: [], probe: [], recoveries: [], start: [], wedges: [], broker: [] };
}

export class SliRecorder {
  readonly #sessions = new Map<string, SessionEvents>();
  readonly #max: number;
  readonly #statusSlowMs: number;
  readonly #startSlowMs: number;

  constructor(options: SliRecorderOptions = {}) {
    this.#max = options.maxEvents ?? MAX_EVENTS;
    this.#statusSlowMs = options.statusSlowMs ?? DEFAULT_STATUS_SLOW_MS;
    this.#startSlowMs = options.startSlowMs ?? DEFAULT_START_SLOW_MS;
  }

  #eventsOf(sessionId: string): SessionEvents {
    let events = this.#sessions.get(sessionId);
    if (events === undefined) {
      events = emptyEvents();
      this.#sessions.set(sessionId, events);
    }
    return events;
  }

  recordStatus(sessionId: string, atMs: number, latencyMs: number): void {
    const list = this.#eventsOf(sessionId).status;
    list.push({ atMs, latencyMs });
    thin(list, (sample) => sample.latencyMs > this.#statusSlowMs, this.#max);
  }

  recordExec(sessionId: string, atMs: number, ok: boolean): void {
    const list = this.#eventsOf(sessionId).exec;
    list.push({ atMs, ok });
    thin(list, (sample) => !sample.ok, this.#max);
  }

  recordProbe(sessionId: string, atMs: number, ok: boolean): void {
    const list = this.#eventsOf(sessionId).probe;
    list.push({ atMs, ok });
    thin(list, (sample) => !sample.ok, this.#max);
  }

  recordRecovery(sessionId: string, atMs: number): void {
    const list = this.#eventsOf(sessionId).recoveries;
    list.push(atMs);
    cap(list, this.#max);
  }

  recordStart(sessionId: string, atMs: number, latencyMs: number): void {
    const list = this.#eventsOf(sessionId).start;
    list.push({ atMs, latencyMs });
    thin(list, (sample) => sample.latencyMs > this.#startSlowMs, this.#max);
  }

  recordWedge(sessionId: string, atMs: number): void {
    const list = this.#eventsOf(sessionId).wedges;
    list.push(atMs);
    cap(list, this.#max);
  }

  recordBroker(sessionId: string, atMs: number, ok: boolean): void {
    const list = this.#eventsOf(sessionId).broker;
    list.push({ atMs, ok });
    thin(list, (sample) => !sample.ok, this.#max);
  }

  // Drops the events of one session that are older than the window ending at nowMs, for good: a later read never needs them.
  #expire(events: SessionEvents, nowMs: number, windowMs: number): void {
    const floor = nowMs - windowMs;
    events.status = events.status.filter((sample) => sample.atMs > floor);
    events.exec = events.exec.filter((sample) => sample.atMs > floor);
    events.probe = events.probe.filter((sample) => sample.atMs > floor);
    events.recoveries = events.recoveries.filter((atMs) => atMs > floor);
    events.start = events.start.filter((sample) => sample.atMs > floor);
    events.wedges = events.wedges.filter((atMs) => atMs > floor);
    events.broker = events.broker.filter((sample) => sample.atMs > floor);
  }

  // The events of a session, with those older than the window dropped for good.
  samplesOf(sessionId: string, nowMs: number, windowMs: number): SliSamples {
    const events = this.#sessions.get(sessionId);
    if (events === undefined) {
      return { status: [], exec: [], probe: [], recoveries: [], start: [], wedges: [], broker: [] };
    }
    this.#expire(events, nowMs, windowMs);
    return {
      status: [...events.status],
      exec: [...events.exec],
      probe: [...events.probe],
      recoveries: [...events.recoveries],
      start: [...events.start],
      wedges: [...events.wedges],
      broker: [...events.broker],
    };
  }

  // Ages every session's events out of the window and forgets a session that has none left. A session the daemon no longer holds
  // keeps its history until then, so a recreated session continues the window it left.
  prune(nowMs: number, windowMs: number): void {
    for (const [sessionId, events] of this.#sessions) {
      this.#expire(events, nowMs, windowMs);
      const empty = Object.values(events).every((list: readonly unknown[]) => list.length === 0);
      if (empty) {
        this.#sessions.delete(sessionId);
      }
    }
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
