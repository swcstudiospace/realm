import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { AuditEntryInput } from "../../src/audit/log.js";
import { makeRealmError, type ErrorCode } from "../../src/core/errors.js";
import type { State } from "../../src/core/states.js";
import type { ContainerObservation, DriftObserver } from "../../src/health/drift-observer.js";
import { startHealthMonitor, type HealAttemptResult, type HealthMonitor } from "../../src/health/monitor.js";
import { createLogger } from "../../src/observe/logger.js";
import { createMetrics, type Metrics } from "../../src/observe/metrics.js";
import { BASELINE, IMAGE_DIGEST, POLICY_DIGEST, policyWithHealth, TOOLCHAINS_LABEL } from "../support/health-fixtures.js";

type MonitorDeps = Parameters<typeof startHealthMonitor>[0];
type MonitoredSession = ReturnType<MonitorDeps["sessions"]>[number];
type DriftSentinel = NonNullable<MonitorDeps["drift"]>;
type ObservedSession = Parameters<DriftObserver["observe"]>[0];

const START = 1_000_000;
const WINDOW_MS = 60_000;
const HEAL_ON = { windowMs: WINDOW_MS, heal: { enabled: true, sustainedEvaluations: 2, maxAttemptsPerWindow: 2, cooldownMs: 5_000 } };
const CLEAN: ContainerObservation = { imageDigest: IMAGE_DIGEST, toolchainsLabel: TOOLCHAINS_LABEL, hardeningFailures: [] };

interface Rig {
  readonly monitor: HealthMonitor;
  readonly metrics: Metrics;
  readonly audits: AuditEntryInput[];
  readonly logs: Record<string, unknown>[];
  readonly heals: string[];
  readonly sessions: MonitoredSession[];
  readonly clock: { nowMs: number; monoMs: number };
  readonly events: { name: string; sessionId: string; correlationId?: string; payload: Readonly<Record<string, unknown>> }[];
  readonly faults: { auditFails: boolean; driftAuditFails: boolean; stopping: boolean };
  readonly drift: {
    container: ContainerObservation;
    observerError: Error | undefined;
    policyDigest: string | undefined;
    persistError: Error | undefined;
    readonly observed: ObservedSession[];
    readonly persisted: unknown[];
  };
}

interface RigOptions {
  readonly health?: unknown;
  readonly heal?: (sessionId: string) => Promise<HealAttemptResult>;
  readonly healDeadlineMs?: number;
  readonly observeDeadlineMs?: number;
  readonly observer?: DriftObserver;
}

function rig(t: TestContext, options: RigOptions = {}): Rig {
  const clock = { nowMs: START, monoMs: START };
  const events: Rig["events"] = [];
  const audits: AuditEntryInput[] = [];
  const logs: Record<string, unknown>[] = [];
  const heals: string[] = [];
  const sessions: MonitoredSession[] = [{ sessionId: "p1", state: "active", workspaceRoot: "/srv/work" }];
  const faults = { auditFails: false, driftAuditFails: false, stopping: false };
  const drift: Rig["drift"] = { container: CLEAN, observerError: undefined, policyDigest: POLICY_DIGEST, persistError: undefined, observed: [], persisted: [] };
  const metrics = createMetrics({ now: () => new Date(clock.nowMs), monotonicMs: () => 0 });
  const logger = createLogger({
    sink: {
      write: (line) => {
        logs.push(JSON.parse(line) as Record<string, unknown>);
        return true;
      },
    },
    level: "debug",
    now: () => new Date(clock.nowMs),
  });
  const observer: DriftObserver =
    options.observer ??
    {
      observe: (session) => {
        drift.observed.push(session);
        return drift.observerError === undefined ? Promise.resolve(drift.container) : Promise.reject(drift.observerError);
      },
    };
  const sentinel: DriftSentinel = {
    baseline: BASELINE,
    observer,
    policyDigestNow: () => drift.policyDigest,
    persist: (report) => {
      if (drift.persistError !== undefined) {
        throw drift.persistError;
      }
      drift.persisted.push(report);
    },
  };
  const monitor = startHealthMonitor({
    policy: policyWithHealth(options.health ?? { windowMs: WINDOW_MS }),
    stateDir: "/unused",
    metrics,
    logger,
    nowMs: () => clock.nowMs,
    monotonicMs: () => clock.monoMs,
    events: {
      emit: (event) => {
        events.push(event);
      },
    },
    intervalMs: 3_600_000,
    driftIntervalMs: 3_600_000,
    sessions: () => sessions,
    drift: sentinel,
    heal:
      options.heal ??
      ((sessionId: string): Promise<HealAttemptResult> => {
        heals.push(sessionId);
        return Promise.resolve<HealAttemptResult>({ outcome: "ok", healthy: true });
      }),
    audit: (entry) => {
      if (faults.auditFails && entry.tool === "health.heal" && entry.phase === "admission") {
        throw makeRealmError("AUDIT_WRITE_FAILED");
      }
      if (faults.driftAuditFails && entry.tool.startsWith("drift.")) {
        throw makeRealmError("AUDIT_WRITE_FAILED");
      }
      audits.push(entry);
    },
    isStopping: () => faults.stopping,
    ...(options.healDeadlineMs === undefined ? {} : { healDeadlineMs: options.healDeadlineMs }),
    ...(options.observeDeadlineMs === undefined ? {} : { observeDeadlineMs: options.observeDeadlineMs }),
  });
  t.after(() => {
    monitor.stop();
  });
  return { monitor, metrics, audits, logs, heals, sessions, clock, events, faults, drift };
}

function burn(r: Rig, sessionId = "p1", failures = 10): void {
  const scoped = r.monitor.metricsOf(sessionId);
  for (let count = 0; count < failures; count += 1) {
    scoped.recordTool("exec", "failed", 1);
  }
}

async function tick(r: Rig, advanceMs = 1_000): Promise<void> {
  r.clock.nowMs += advanceMs;
  r.clock.monoMs += advanceMs;
  await r.monitor.evaluate();
}

function eventsOf(r: Rig, event: string): Record<string, unknown>[] {
  return r.logs.filter((line) => line["event"] === event);
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

// ---- E12: verdicts ------------------------------------------------------------------------------------------------------------------

void test("a session is not judged until the first evaluation, and its verdict then surfaces in the status summary and the metrics", async (t) => {
  const r = rig(t);
  assert.deepEqual(r.monitor.summaryOf("p1"), {}, "no verdict before a job has judged the session");
  const scoped = r.monitor.metricsOf("p1");
  for (let count = 0; count < 5; count += 1) {
    scoped.recordTool("exec", "done", 1);
  }
  await tick(r);
  assert.deepEqual(r.monitor.summaryOf("p1").health, { verdict: "healthy", burnRate: 0, windowMs: WINDOW_MS, evaluatedAt: new Date(r.clock.nowMs).toISOString() });
  assert.deepEqual(r.metrics.snapshot().sessionHealth, [{ sessionId: "p1", verdict: "healthy", burnRate: 0, healAttempts: 0 }]);
  burn(r);
  await tick(r);
  const health = r.monitor.summaryOf("p1").health;
  assert.equal(health?.verdict, "burning");
  assert.equal(health.burnRate, 66.667, "10 failures in 15 calls against a budget of 1 percent");
  assert.equal(r.metrics.snapshot().sessionHealth?.[0]?.verdict, "burning");
  assert.deepEqual(r.monitor.summaryOf("p1").drift, undefined, "the drift member is absent until the sentinel has observed the session");
});

void test("the verdict recovers when the window rolls over, and each change is logged once", async (t) => {
  const r = rig(t);
  burn(r);
  await tick(r);
  await tick(r);
  assert.equal(eventsOf(r, "health.verdict").length, 1, "an unchanged verdict is not logged again");
  assert.equal(eventsOf(r, "health.verdict")[0]?.["to"], "burning");
  await tick(r, WINDOW_MS + 1_000);
  assert.equal(r.monitor.summaryOf("p1").health?.verdict, "healthy");
  assert.deepEqual(eventsOf(r, "health.verdict").map((line) => [line["from"], line["to"]]), [
    [null, "burning"],
    ["burning", "healthy"],
  ]);
});

void test("probe results and recoveries reach the verdict through the monitor", async (t) => {
  const r = rig(t);
  for (let count = 0; count < 5; count += 1) {
    r.monitor.recordProbe("p1", false);
  }
  await tick(r);
  assert.equal(r.monitor.summaryOf("p1").health?.verdict, "burning", "5 failed liveness probes");
  const quiet = rig(t);
  for (let count = 0; count < 6; count += 1) {
    quiet.monitor.metricsOf("p1").recordReviveAttempt();
  }
  await tick(quiet);
  assert.equal(quiet.monitor.summaryOf("p1").health?.verdict, "burning", "6 recoveries against a limit of 3");
});

void test("a session the daemon no longer holds loses its verdict and its drift row", async (t) => {
  const r = rig(t);
  burn(r);
  await tick(r);
  r.sessions.length = 0;
  await tick(r);
  assert.deepEqual(r.monitor.summaryOf("p1"), {});
  assert.deepEqual(r.metrics.snapshot().sessionHealth, []);
});

void test("a monitor that is stopping judges nothing", async (t) => {
  const r = rig(t);
  burn(r);
  r.faults.stopping = true;
  await tick(r);
  assert.deepEqual(r.monitor.summaryOf("p1"), {});
});

void test("a wall clock that steps neither hides recent failures nor erases history: the windows run on the monotonic clock", async (t) => {
  const r = rig(t);
  burn(r);
  await tick(r);
  assert.equal(r.monitor.summaryOf("p1").health?.verdict, "burning");
  // An NTP step back by a day, then one forward by a week: the monotonic clock moved one second.
  r.clock.nowMs -= 86_400_000;
  r.clock.monoMs += 1_000;
  await r.monitor.evaluate();
  assert.equal(r.monitor.summaryOf("p1").health?.verdict, "burning", "the failures are not in the future after a backward step");
  r.clock.nowMs += 7 * 86_400_000;
  r.clock.monoMs += 1_000;
  await r.monitor.evaluate();
  assert.equal(r.monitor.summaryOf("p1").health?.verdict, "burning", "a forward step does not erase the window");
  assert.equal(r.monitor.summaryOf("p1").health?.evaluatedAt, new Date(r.clock.nowMs).toISOString(), "the report still states wall time");
});

void test("start latency, wedge fences and broker failures reach the verdict, and outlive the session's registry entry", async (t) => {
  const wedged = rig(t);
  wedged.monitor.recordWedge("p1");
  await tick(wedged);
  assert.equal(wedged.monitor.summaryOf("p1").health?.verdict, "healthy", "one wedge is the allowance");
  wedged.monitor.recordWedge("p1");
  await tick(wedged);
  assert.equal(wedged.monitor.summaryOf("p1").health?.verdict, "burning", "two wedges against maxWedges 1");
  // The wedge reap destroys the session; a fresh up must not start with a clean slate.
  wedged.sessions.length = 0;
  await tick(wedged);
  assert.deepEqual(wedged.monitor.summaryOf("p1"), {});
  wedged.sessions.push({ sessionId: "p1", state: "active", workspaceRoot: "/srv/work" });
  await tick(wedged);
  assert.equal(wedged.monitor.summaryOf("p1").health?.verdict, "burning", "the recreated session continues the window it left");

  const broker = rig(t);
  for (let count = 0; count < 5; count += 1) {
    broker.monitor.recordBroker("p1", false);
  }
  await tick(broker);
  assert.equal(broker.monitor.summaryOf("p1").health?.verdict, "burning", "5 of 5 admitted brokered requests failed at the source");

  const slow = rig(t);
  for (let count = 0; count < 5; count += 1) {
    slow.monitor.recordStart("p1", 120_000);
  }
  await tick(slow);
  assert.equal(slow.monitor.summaryOf("p1").health?.verdict, "burning", "5 starts of 5 past startP95Ms");
});

void test("a user command that outlived its deadline is not a service fault", async (t) => {
  const r = rig(t);
  const scoped = r.monitor.metricsOf("p1");
  for (let count = 0; count < 10; count += 1) {
    scoped.recordTool("exec", "refused", 28_500, "TOOL_TIMEOUT");
  }
  await tick(r);
  assert.equal(r.monitor.summaryOf("p1").health?.verdict, "healthy");
});

// ---- E12: self-healing ------------------------------------------------------------------------------------------------------------

void test("a sustained burn runs the existing heal loop, audited as a pair, and the attempt is counted", async (t) => {
  const r = rig(t, { health: HEAL_ON });
  burn(r);
  await tick(r);
  assert.deepEqual(r.heals, [], "one burning evaluation is not sustained");
  await tick(r);
  assert.deepEqual(r.heals, ["p1"]);
  assert.deepEqual(r.audits.map((entry) => [entry.tool, entry.phase, entry.outcome, entry.sessionId]), [
    ["health.heal", "admission", "ok", "p1"],
    ["health.heal", "result", "ok", "p1"],
  ]);
  assert.equal(r.audits[0]?.correlationId, r.audits[1]?.correlationId, "the pair joins on one correlation id");
  assert.equal(r.metrics.snapshot().sessionHealth?.[0]?.healAttempts, 1);
});

void test("an attempt is receipted: the audit result line carries the receipt digest, which the heal event repeats", async (t) => {
  const heal = (): Promise<HealAttemptResult> => Promise.resolve<HealAttemptResult>({ outcome: "ok", healthy: true, rounds: 2, applied: 1, remaining: [] });
  const r = rig(t, { health: HEAL_ON, heal });
  burn(r);
  await tick(r);
  await tick(r);
  const result = r.audits.find((entry) => entry.phase === "result");
  assert.ok(result?.sha256 !== undefined && /^[0-9a-f]{64}$/.test(result.sha256));
  const healEvents = r.events.filter((event) => event.name === "realm.health.heal");
  assert.equal(healEvents.length, 1);
  assert.equal(healEvents[0]?.payload["digest"], result.sha256);
  assert.equal(healEvents[0].correlationId, result.correlationId, "the event joins the audit pair");
  assert.equal(healEvents[0].payload["rounds"], 2);
  assert.equal(healEvents[0].payload["applied"], 1);
  assert.equal(healEvents[0].payload["verdict"], "burning");
  assert.equal(r.events.filter((event) => event.name === "realm.health.escalated").length, 0, "a healthy result does not escalate");
});

void test("repeat failure escalates once, with an audit line and an event, and no further heal runs until the session is healthy", async (t) => {
  let calls = 0;
  const failing = (): Promise<HealAttemptResult> => {
    calls += 1;
    return Promise.resolve<HealAttemptResult>({ outcome: "ok", healthy: false, remaining: ["agentos"] });
  };
  const r = rig(t, { health: HEAL_ON, heal: failing });
  burn(r);
  await tick(r); // burning 1
  await tick(r); // attempt 1: unhealthy
  assert.equal(r.events.filter((event) => event.name === "realm.health.escalated").length, 0);
  await tick(r, 4_000); // burning 1
  await tick(r, 4_000); // attempt 2: unhealthy again, the repeat failure
  const escalations = r.events.filter((event) => event.name === "realm.health.escalated");
  assert.equal(escalations.length, 1);
  assert.equal(escalations[0]?.payload["reason"], "repeat-failure");
  assert.equal(escalations[0].sessionId, "p1");
  const lines = r.audits.filter((entry) => entry.tool === "health.escalate");
  assert.equal(lines.length, 1);
  assert.equal(lines[0]?.correlationId, escalations[0].correlationId);
  assert.equal(eventsOf(r, "health.escalated").length, 1);
  assert.equal(calls, 2);
  for (let count = 0; count < 4; count += 1) {
    await tick(r, 10_000);
  }
  assert.equal(calls, 2, "latched: no attempt while the burn goes on");
  assert.equal(eventsOf(r, "health.heal_skipped").at(-1)?.["reason"], "escalated");
  assert.equal(r.events.filter((event) => event.name === "realm.health.escalated").length, 1, "raised once");
});

void test("spending the cap while the session still burns escalates once, even when the loop reported healthy", async (t) => {
  const r = rig(t, { health: HEAL_ON });
  burn(r);
  await tick(r);
  await tick(r); // attempt 1
  await tick(r, 4_000);
  await tick(r, 4_000); // attempt 2
  await tick(r);
  await tick(r); // sustained, cap spent
  const escalations = r.events.filter((event) => event.name === "realm.health.escalated");
  assert.equal(escalations.length, 1);
  assert.equal(escalations[0]?.payload["reason"], "window-cap");
  await tick(r);
  await tick(r);
  assert.equal(r.events.filter((event) => event.name === "realm.health.escalated").length, 1);
});

void test("the heal budget survives a session recreate: destroy and up again does not reopen the cap or skip the cooldown", async (t) => {
  const r = rig(t, { health: HEAL_ON });
  burn(r);
  await tick(r);
  await tick(r); // attempt 1
  assert.equal(r.heals.length, 1);
  const [session] = r.sessions;
  assert.ok(session);
  r.sessions.length = 0;
  await tick(r);
  r.sessions.push(session);
  burn(r);
  await tick(r);
  await tick(r); // sustained again, 3000 ms after the attempt on a 5000 ms cooldown
  assert.equal(r.heals.length, 1, "the cooldown carried over the recreate");
  assert.equal(eventsOf(r, "health.heal_skipped").at(-1)?.["reason"], "cooldown");
});

void test("self-healing is off by default: a long burn is reported and never repaired", async (t) => {
  const r = rig(t, { health: { windowMs: WINDOW_MS } });
  burn(r);
  for (let count = 0; count < 8; count += 1) {
    await tick(r);
  }
  assert.deepEqual(r.heals, []);
  assert.equal(r.monitor.summaryOf("p1").health?.verdict, "burning");
  assert.deepEqual(r.audits, []);
});

void test("heal attempts are capped per window, the cooldown is honoured, and the window reopens when old attempts age out", async (t) => {
  const r = rig(t, { health: HEAL_ON });
  burn(r);
  await tick(r); // T+1000: burning 1
  await tick(r); // T+2000: attempt 1
  assert.equal(r.heals.length, 1);
  await tick(r); // T+3000: burning 1
  await tick(r); // T+4000: sustained, 2000 ms after the attempt: cooldown
  assert.equal(r.heals.length, 1, "inside the cooldown");
  assert.deepEqual(eventsOf(r, "health.heal_skipped").at(-1)?.["reason"], "cooldown");
  await tick(r, 4_000); // T+8000: sustained and 6000 ms after the attempt
  assert.equal(r.heals.length, 2);
  await tick(r); // T+9000: a fresh run
  await tick(r); // T+10000: sustained, but two attempts are in the window
  assert.equal(r.heals.length, 2, "the cap holds");
  assert.deepEqual(eventsOf(r, "health.heal_skipped").at(-1)?.["reason"], "window-cap");
  await tick(r, WINDOW_MS); // the failures and the first attempt are out of the window: healthy
  assert.equal(r.monitor.summaryOf("p1").health?.verdict, "healthy");
  assert.equal(r.heals.length, 2);
  burn(r);
  await tick(r);
  await tick(r);
  assert.equal(r.heals.length, 3, "an attempt aged out of the window, so one is available again");
});

void test("heal never runs for a session that is not bound, and a session that binds later needs its own sustained burn", async (t) => {
  const r = rig(t, { health: HEAL_ON });
  burn(r);
  const [session] = r.sessions;
  assert.ok(session);
  r.sessions[0] = { ...session, state: "unbound" };
  for (let count = 0; count < 5; count += 1) {
    await tick(r);
  }
  assert.deepEqual(r.heals, []);
  assert.equal(eventsOf(r, "health.heal_skipped").at(-1)?.["reason"], "unbound");
  assert.deepEqual(r.audits, [], "no attempt, so no audit line");
  for (const state of ["connecting", "stopping"] as const satisfies readonly State[]) {
    r.sessions[0] = { ...session, state };
    await tick(r);
    await tick(r);
    assert.deepEqual(r.heals, [], state);
    assert.equal(eventsOf(r, "health.heal_skipped").at(-1)?.["reason"], "transitioning");
  }
  r.sessions[0] = { ...session, state: "active" };
  await tick(r);
  assert.deepEqual(r.heals, [], "the run starts over once bound");
  await tick(r);
  assert.deepEqual(r.heals, ["p1"]);
});

void test("a session in error with its binding kept is healed, as the heal loop is for exactly that state", async (t) => {
  const r = rig(t, { health: HEAL_ON });
  burn(r);
  r.monitor.recordStart("p1", 10);
  const [session] = r.sessions;
  assert.ok(session);
  r.sessions[0] = { ...session, state: "error" };
  await tick(r);
  await tick(r);
  assert.deepEqual(r.heals, ["p1"]);
});

void test("a session in error is not healed while an operation holds its lock, and the heal seam is never called", async (t) => {
  const r = rig(t, { health: HEAL_ON });
  burn(r);
  r.monitor.recordStart("p1", 10);
  const [session] = r.sessions;
  assert.ok(session);
  r.sessions[0] = { ...session, state: "error", operationInFlight: true };
  for (let count = 0; count < 5; count += 1) {
    await tick(r);
  }
  assert.equal(r.heals.length, 0);
  assert.equal(r.audits.length, 0, "no attempt, so no audit line");
  assert.equal(eventsOf(r, "health.heal_skipped").at(-1)?.["reason"], "operation-in-flight");
  r.sessions[0] = { ...session, state: "error", operationInFlight: false };
  await tick(r);
  await tick(r);
  assert.deepEqual(r.heals, ["p1"], "once the operation settles the sustained burn is healed: no budget was spent");
});

void test("a session in error that never reached active is not healed", async (t) => {
  const r = rig(t, { health: HEAL_ON });
  burn(r);
  const [session] = r.sessions;
  assert.ok(session);
  r.sessions[0] = { ...session, state: "error" };
  for (let count = 0; count < 5; count += 1) {
    await tick(r);
  }
  assert.equal(r.heals.length, 0);
  assert.equal(eventsOf(r, "health.heal_skipped").at(-1)?.["reason"], "never-active");
});

void test("an idle session that was seen active still heals on a sustained burn", async (t) => {
  const r = rig(t, { health: HEAL_ON });
  burn(r);
  await tick(r);
  await tick(r);
  assert.deepEqual(r.heals, ["p1"]);
});

void test("an attempt that cannot be audited is not made and spends none of the budget", async (t) => {
  const r = rig(t, { health: HEAL_ON });
  burn(r);
  r.faults.auditFails = true;
  await tick(r);
  await tick(r);
  await tick(r);
  assert.deepEqual(r.heals, [], "no unaudited repair");
  assert.equal(eventsOf(r, "health.heal_unaudited").length >= 1, true);
  assert.equal(r.metrics.snapshot().sessionHealth?.[0]?.healAttempts, 0);
  r.faults.auditFails = false;
  await tick(r);
  assert.deepEqual(r.heals, ["p1"], "still due once the audit works: nothing was spent");
});

void test("a heal that is refused or throws is audited with its catalogue code and does not stop the monitor", async (t) => {
  const failing = (code: ErrorCode) => (): Promise<HealAttemptResult> => Promise.reject(makeRealmError(code));
  const r = rig(t, { health: HEAL_ON, heal: failing("OPENSHELL_START_FAILED") });
  burn(r);
  await tick(r);
  await tick(r);
  assert.deepEqual(r.audits.map((entry) => [entry.phase, entry.outcome]), [
    ["admission", "ok"],
    ["result", "OPENSHELL_START_FAILED"],
  ]);
  assert.equal(r.monitor.summaryOf("p1").health?.verdict, "burning", "the monitor still judges");
  const refused = rig(t, { health: HEAL_ON, heal: () => Promise.resolve<HealAttemptResult>({ outcome: "REALM_UNBOUND", healthy: false }) });
  burn(refused);
  await tick(refused);
  await tick(refused);
  assert.equal(refused.audits.at(-1)?.outcome, "REALM_UNBOUND");
});

void test("a heal that outlives its deadline is recorded as timed out, and no second heal overlaps it", async (t) => {
  const control: { release: (() => void) | undefined } = { release: undefined };
  let started = 0;
  const hung = (): Promise<HealAttemptResult> => {
    started += 1;
    return new Promise<HealAttemptResult>((resolve) => {
      control.release = () => {
        resolve({ outcome: "ok", healthy: true });
      };
    });
  };
  const r = rig(t, { health: HEAL_ON, heal: hung, healDeadlineMs: 20 });
  burn(r);
  await tick(r);
  await tick(r);
  assert.equal(started, 1);
  assert.equal(r.audits.at(-1)?.outcome, "TOOL_TIMEOUT");
  await tick(r, 10_000);
  await tick(r);
  assert.equal(started, 1, "the first loop is still running");
  assert.equal(eventsOf(r, "health.heal_skipped").at(-1)?.["reason"], "in-flight");
  assert.ok(control.release);
  control.release();
  await settle();
  await tick(r);
  assert.equal(started, 2, "once the first loop settles, the next attempt is allowed");
});

// ---- E11: the drift sentinel ------------------------------------------------------------------------------------------------------

void test("a matching environment is clean: a report, a metric row and no audit line", async (t) => {
  const r = rig(t);
  await r.monitor.observeDrift();
  assert.equal(r.drift.persisted.length, 1);
  const summary = r.monitor.summaryOf("p1").drift;
  assert.equal(summary?.drifted, false);
  assert.deepEqual(summary.dimensions, []);
  assert.equal(summary.at, new Date(START).toISOString());
  assert.deepEqual(r.audits, []);
  assert.deepEqual(r.metrics.snapshot().sessionDrift, [{ sessionId: "p1", drifted: false, driftedDimensions: 0, detections: 0 }]);
  assert.deepEqual(r.drift.observed, [{ sessionId: "p1", workspaceRoot: "/srv/work" }]);
});

const DRIFTS: readonly (readonly [string, (r: Rig) => void])[] = [
  ["image", (r) => { r.drift.container = { ...CLEAN, imageDigest: `sha256:${"9".repeat(64)}` }; }],
  ["toolchains", (r) => { r.drift.container = { ...CLEAN, toolchainsLabel: TOOLCHAINS_LABEL.replace("rust=1.98.1", "rust=1.99.0") }; }],
  ["policy", (r) => { r.drift.policyDigest = "f".repeat(64); }],
  ["hardening", (r) => { r.drift.container = { ...CLEAN, hardeningFailures: ["privileged"] }; }],
];

for (const [dimension, introduce] of DRIFTS) {
  void test(`drift in the ${dimension} dimension is detected, audited once, counted, and cleared when the environment matches again`, async (t) => {
    const r = rig(t);
    introduce(r);
    await r.monitor.observeDrift();
    const summary = r.monitor.summaryOf("p1").drift;
    assert.equal(summary?.drifted, true);
    assert.deepEqual(summary.dimensions, [dimension]);
    assert.deepEqual(r.audits.map((entry) => [entry.tool, entry.phase, entry.outcome, entry.sessionId]), [[`drift.detected.${dimension}`, "result", "ok", "p1"]]);
    assert.equal(r.audits[0]?.sha256, summary.digest, "the line names the report it records");
    assert.equal(r.metrics.snapshot().sessionDrift?.[0]?.detections, 1);
    assert.equal(r.metrics.snapshot().sessionDrift?.[0]?.drifted, true);
    assert.equal(eventsOf(r, "drift.detected").length, 1);
    await r.monitor.observeDrift();
    assert.equal(r.audits.length, 1, "a drift that persists is not audited again");
    assert.equal(r.metrics.snapshot().sessionDrift?.[0]?.detections, 1);
    r.drift.container = CLEAN;
    r.drift.policyDigest = POLICY_DIGEST;
    await r.monitor.observeDrift();
    assert.equal(r.monitor.summaryOf("p1").drift?.drifted, false);
    assert.deepEqual(r.audits.map((entry) => entry.tool), [`drift.detected.${dimension}`, `drift.cleared.${dimension}`]);
    assert.equal(r.metrics.snapshot().sessionDrift?.[0]?.drifted, false);
  });
}

void test("FF-H-10: an observation that fails neither clears a drift in force nor starts one, and the drift is cleared only by a read that finds it gone", async (t) => {
  const r = rig(t);
  r.drift.container = { ...CLEAN, imageDigest: "sha256:other" };
  await r.monitor.observeDrift();
  r.drift.observerError = new Error("engine down");
  await r.monitor.observeDrift();
  await r.monitor.observeDrift();
  assert.deepEqual(r.audits.map((entry) => entry.tool), ["drift.detected.image"], "an engine blip is not a clear, and not a second detection");
  assert.equal(r.metrics.snapshot().sessionDrift?.[0]?.driftedDimensions, 1, "the drift stays counted while it cannot be re-read");
  r.drift.observerError = undefined;
  r.drift.container = CLEAN;
  await r.monitor.observeDrift();
  assert.deepEqual(r.audits.map((entry) => entry.tool), ["drift.detected.image", "drift.cleared.image"]);
  // A blip on a clean session starts no drift.
  r.drift.observerError = new Error("engine down");
  await r.monitor.observeDrift();
  assert.equal(r.audits.length, 2);
});

void test("two dimensions drifting at once are each audited, in the report's dimension order", async (t) => {
  const r = rig(t);
  r.drift.container = { ...CLEAN, hardeningFailures: ["rootless"], imageDigest: "sha256:other" };
  await r.monitor.observeDrift();
  assert.deepEqual(r.audits.map((entry) => entry.tool), ["drift.detected.image", "drift.detected.hardening"]);
  assert.equal(r.metrics.snapshot().sessionDrift?.[0]?.detections, 2);
  assert.equal(r.metrics.snapshot().sessionDrift?.[0]?.driftedDimensions, 2);
});

void test("the persisted report is the one the status summarises, and is the same for the same observation", async (t) => {
  const r = rig(t);
  r.drift.container = { ...CLEAN, hardeningFailures: ["privileged"] };
  await r.monitor.observeDrift();
  await r.monitor.observeDrift();
  const [first, second] = r.drift.persisted as { readonly digest: string; readonly drifted: boolean }[];
  assert.equal(first?.drifted, true);
  assert.equal(first.digest, second?.digest, "the same observation at the same time is the same report");
  assert.equal(r.monitor.summaryOf("p1").drift?.digest, first.digest);
});

void test("FF-H-10: what the observer cannot read this time is unavailable, not drift, and the failure is logged without the error text", async (t) => {
  const r = rig(t);
  r.drift.observerError = new Error("connect ECONNREFUSED /run/user/1000/podman/podman.sock");
  await r.monitor.observeDrift();
  const summary = r.monitor.summaryOf("p1").drift;
  assert.ok(summary !== undefined);
  assert.equal(summary.drifted, false, "an engine blip is not a finding about the environment");
  assert.equal(summary.dimensions.length, 0);
  assert.deepEqual(summary.unavailable, ["image", "toolchains", "hardening"], "the policy digest was still read");
  const failure = eventsOf(r, "drift.observe_failed")[0];
  assert.equal(failure?.["code"], "SCHEMA_INVALID");
  assert.ok(!JSON.stringify(r.logs).includes("ECONNREFUSED"));
});

void test("an observation that never settles is bounded", async (t) => {
  const hung: DriftObserver = { observe: () => new Promise<ContainerObservation>(() => undefined) };
  const r = rig(t, { observer: hung, observeDeadlineMs: 20 });
  await r.monitor.observeDrift();
  assert.deepEqual(r.monitor.summaryOf("p1").drift?.unavailable, ["image", "toolchains", "hardening"]);
  assert.equal(eventsOf(r, "drift.observe_failed")[0]?.["code"], "TOOL_TIMEOUT");
});

void test("only an active session is observed", async (t) => {
  const r = rig(t);
  for (const state of ["unbound", "connecting", "stopping", "error"] as const satisfies readonly State[]) {
    r.sessions[0] = { sessionId: "p1", state, workspaceRoot: "/srv/work" };
    await r.monitor.observeDrift();
  }
  assert.deepEqual(r.drift.observed, []);
  assert.deepEqual(r.monitor.summaryOf("p1"), {});
});

void test("a report that cannot be persisted, and an audit line that cannot be written, are each logged and do not stop the sentinel", async (t) => {
  const r = rig(t);
  r.drift.persistError = new Error("disk full");
  r.faults.driftAuditFails = true;
  r.drift.container = { ...CLEAN, hardeningFailures: ["privileged"] };
  await r.monitor.observeDrift();
  assert.equal(eventsOf(r, "drift.persist_failed").length, 1);
  assert.equal(eventsOf(r, "drift.audit_failed").length, 1);
  assert.equal(r.monitor.summaryOf("p1").drift?.drifted, true, "the verdict is still in memory");
  assert.equal(r.metrics.snapshot().sessionDrift?.[0]?.detections, 1);
});

void test("the sentinel runs no heal and mutates nothing: drift alone never calls the heal seam", async (t) => {
  const r = rig(t, { health: HEAL_ON });
  r.drift.container = { ...CLEAN, hardeningFailures: ["privileged", "rootless"] };
  r.drift.policyDigest = undefined;
  for (let count = 0; count < 6; count += 1) {
    await r.monitor.observeDrift();
  }
  assert.deepEqual(r.heals, []);
  assert.deepEqual(r.audits.map((entry) => entry.tool.startsWith("drift.")), [true, true]);
});

void test("a stopping daemon observes nothing", async (t) => {
  const r = rig(t);
  r.faults.stopping = true;
  await r.monitor.observeDrift();
  assert.deepEqual(r.drift.observed, []);
});

void test("two sessions are judged and observed independently, in session id order", async (t) => {
  const r = rig(t);
  r.sessions.push({ sessionId: "p0", state: "active", workspaceRoot: "/srv/other" });
  burn(r, "p1");
  await tick(r);
  await r.monitor.observeDrift();
  assert.deepEqual(r.metrics.snapshot().sessionHealth?.map((row) => [row.sessionId, row.verdict]), [
    ["p0", "healthy"],
    ["p1", "burning"],
  ]);
  assert.deepEqual(r.drift.observed.map((session) => session.sessionId), ["p0", "p1"]);
});

void test("a session that goes down while a pass runs is not judged: no drift line and no report", async (t) => {
  const sessions: { current: MonitoredSession[] | undefined } = { current: undefined };
  const observer: DriftObserver = {
    observe: (session) => {
      if (session.sessionId === "p0") return Promise.resolve(CLEAN);
      // p1 is brought down while the pass is on it: its container is gone, so the reading differs everywhere.
      assert.ok(sessions.current);
      sessions.current[0] = { sessionId: "p1", state: "unbound", workspaceRoot: "/srv/work" };
      return Promise.resolve({ ...CLEAN, imageDigest: "sha256:other", hardeningFailures: ["privileged"] });
    },
  };
  const r = rig(t, { observer });
  sessions.current = r.sessions;
  r.sessions.push({ sessionId: "p0", state: "active", workspaceRoot: "/srv/other" });
  await r.monitor.observeDrift();
  assert.deepEqual(r.audits, []);
  assert.equal(r.drift.persisted.length, 1, "only the session still up has a report");
  assert.equal(r.monitor.summaryOf("p1").drift, undefined);
});

// ---- Timers -----------------------------------------------------------------------------------------------------------------------

void test("the monitor arms exactly two timers at its cadences, neither holds the process open, and stop clears both", async (t) => {
  const armed: { readonly ms: number; readonly callback: () => void; readonly handle: NodeJS.Timeout; cleared: boolean }[] = [];
  t.mock.method(globalThis, "setInterval", (callback: () => void, ms: number): NodeJS.Timeout => {
    const handle = setTimeout(() => undefined, 2 ** 31 - 1);
    armed.push({ ms, callback, handle, cleared: false });
    return handle;
  });
  t.mock.method(globalThis, "clearInterval", (handle: NodeJS.Timeout | string | number | undefined): void => {
    const entry = armed.find((candidate) => candidate.handle === handle);
    if (entry !== undefined) {
      entry.cleared = true;
    }
  });
  t.after(() => {
    for (const entry of armed) {
      clearTimeout(entry.handle);
    }
  });
  const r = rig(t);
  assert.deepEqual(armed.map((entry) => entry.ms), [3_600_000, 3_600_000]);
  assert.ok(armed.every((entry) => !entry.handle.hasRef()));
  burn(r);
  armed[0]?.callback();
  armed[1]?.callback();
  await settle();
  assert.equal(r.monitor.summaryOf("p1").health?.verdict, "burning", "the evaluate timer judges the session");
  assert.equal(r.monitor.summaryOf("p1").drift?.drifted, false, "the drift timer observes it");
  r.monitor.stop();
  assert.ok(armed.every((entry) => entry.cleared));
});
