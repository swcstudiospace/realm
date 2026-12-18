// The liveness contract of the health loop (n2-1): the heartbeat and the revive.
//
// Heartbeat: a healthy probe records nothing per probe; one heartbeat per HEARTBEAT_PROBE_CADENCE
// consecutive healthy probes lands in the log and the metrics, carrying the layers the probe proves
// (the transport answered, the runner answered). A failed probe resets the cadence.
//
// Revive: the bounded reattach as a named, single-flight, audited lifecycle. revive.begin opens the
// audit pair and revive.end closes it with the catalogue outcome, joining on one correlation id;
// the metrics count attempts and results as the refresh counters do. restart() starts the runner
// against the recorded container and never replaces it, so a revive reuses the container — only a
// refresh swaps it. The interval timer, the sleeps and the audit seam are fakes, so no test sleeps
// or touches a disk.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { makeRealmError, RealmError, type ErrorCode } from "../../src/core/errors.js";
import type { StateSnapshot } from "../../src/core/state-machine.js";
import type { AuditEntryInput } from "../../src/audit/log.js";
import { HEARTBEAT_PROBE_CADENCE, SessionHealth, type SessionReattachPolicy } from "../../src/daemon/sessions.js";
import { createMetrics, type Metrics } from "../../src/observe/metrics.js";
import type { RealmHandle } from "../../src/realm/compose.js";
import type { Logger } from "../../src/observe/logger.js";
import { LIFECYCLE_CONTRACT_VERSION } from "../../src/core/lifecycle-contract.js";

type StateName = StateSnapshot["state"];

const AT = "2026-12-08T00:00:00.000Z";

function snapshotOf(state: StateName, reason: string): StateSnapshot {
  return { contractVersion: LIFECYCLE_CONTRACT_VERSION, state, reason, lastTransitionAt: AT };
}

// One scripted probe outcome: a state the probe leaves the session in, "stale-error" (the probe
// reports error while the session record already left error), or a code the probe throws with.
type ProbeStep = StateName | "stale-error" | ErrorCode | RealmError;

// One scripted restart outcome: a state it leaves the session in, a code it refuses with, or
// "hang" — a promise the arrangement holds until releaseStart settles it.
type StartOutcome = StateName | ErrorCode | "hang";

interface Arrangement {
  readonly starts: () => number;
  readonly waits: readonly number[];
  readonly logged: readonly (readonly [string, Record<string, unknown> | undefined])[];
  readonly audited: readonly AuditEntryInput[];
  readonly metrics: Metrics;
  readonly tick: () => Promise<void>;
  readonly flush: () => Promise<void>;
  readonly stateNow: () => StateName;
  readonly releaseStart: (state: StateName) => void;
}

type ReattachInput = Omit<SessionReattachPolicy, "sleep" | "restart">;

function arrange(
  t: TestContext,
  policy: ReattachInput | undefined,
  probeOutcomes: readonly ProbeStep[],
  startOutcomes: readonly StartOutcome[] = [],
): Arrangement {
  let state: StateName = "active";
  let probeCalls = 0;
  let startCalls = 0;
  let release: ((snapshot: StateSnapshot) => void) | undefined;
  const listeners: ((event: { type: "state.transition"; from: StateName; to: StateName; reason: string }) => void)[] = [];
  const logged: (readonly [string, Record<string, unknown> | undefined])[] = [];
  const audited: AuditEntryInput[] = [];
  const waits: number[] = [];
  const callback: { current: (() => void) | undefined } = { current: undefined };
  t.mock.method(globalThis, "setInterval", (fn: () => void): NodeJS.Timeout => {
    callback.current = fn;
    return setTimeout(() => undefined, 2 ** 31 - 1);
  });
  t.mock.method(globalThis, "clearInterval", (handle: NodeJS.Timeout): void => {
    clearTimeout(handle);
  });
  const controller = {
    events: {
      subscribe: (listener: (event: { type: "state.transition"; from: StateName; to: StateName; reason: string }) => void): (() => void) => {
        listeners.push(listener);
        return () => undefined;
      },
    },
    snapshot: (): StateSnapshot => snapshotOf(state, "reason"),
    probe: (): Promise<StateSnapshot> => {
      const outcome = probeOutcomes[probeCalls] ?? "active";
      probeCalls += 1;
      if (outcome === "stale-error") {
        return Promise.resolve(snapshotOf("error", "probe failed"));
      }
      if (outcome === "active" || outcome === "error") {
        state = outcome;
        return Promise.resolve(snapshotOf(outcome, outcome === "error" ? "probe failed" : "ok"));
      }
      if (outcome instanceof RealmError) {
        state = "error";
        return Promise.reject(outcome);
      }
      state = "error";
      return Promise.reject(makeRealmError(outcome as ErrorCode));
    },
    denialCause: (): null => null,
  };
  const restart = (): Promise<StateSnapshot> => {
    const outcome = startOutcomes[startCalls] ?? "error";
    startCalls += 1;
    if (outcome === "hang") {
      return new Promise<StateSnapshot>((resolve) => {
        release = resolve;
      });
    }
    if (outcome === "active" || outcome === "error") {
      state = outcome;
      return Promise.resolve(snapshotOf(outcome, "start"));
    }
    return Promise.reject(makeRealmError(outcome as ErrorCode));
  };
  const logger = {
    info: (event: string, fields?: Record<string, unknown>): void => {
      logged.push([event, fields]);
    },
    warn: (event: string, fields?: Record<string, unknown>): void => {
      logged.push([event, fields]);
    },
  } as unknown as Logger;
  const metrics = createMetrics({ now: () => new Date(AT), monotonicMs: () => 0 });
  const health = new SessionHealth({
    sessionId: "s",
    handle: { controller } as unknown as RealmHandle,
    metrics,
    logger,
    isStopping: (): boolean => false,
    onProbeFailure: undefined,
    upIdOf: () => undefined,
    appendAudit: (entry: AuditEntryInput): void => {
      audited.push(entry);
    },
    reattach:
      policy === undefined
        ? undefined
        : {
            ...policy,
            restart,
            sleep: (ms: number): Promise<void> => {
              waits.push(ms);
              return Promise.resolve();
            },
          },
  });
  t.after(() => {
    health.dispose();
  });
  for (const listener of listeners) {
    listener({ type: "state.transition", from: "connecting", to: "active", reason: "up" });
  }
  const flush = async (): Promise<void> => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const tick = async (): Promise<void> => {
    assert.ok(callback.current, "the health loop armed its timer");
    callback.current();
    await flush();
  };
  return {
    starts: () => startCalls,
    waits,
    logged,
    audited,
    metrics,
    tick,
    flush,
    stateNow: () => state,
    releaseStart: (next: StateName): void => {
      assert.ok(release, "a restart is hanging");
      state = next;
      release(snapshotOf(next, "start"));
      release = undefined;
    },
  };
}

const POLICY: ReattachInput = { attempts: 3, delayMs: 5_000 };
const HEALTHY: readonly ProbeStep[] = Array.from({ length: HEARTBEAT_PROBE_CADENCE * 2 }, () => "active" as const);

void test("heartbeat: one heartbeat per cadence of consecutive healthy probes, none before", async (t) => {
  const run = arrange(t, POLICY, HEALTHY);
  for (let i = 0; i < HEARTBEAT_PROBE_CADENCE - 1; i += 1) {
    await run.tick();
  }
  assert.equal(run.logged.some(([event]) => event === "health.heartbeat"), false, "no heartbeat before the cadence");
  assert.equal(run.metrics.snapshot().heartbeats, 0);
  await run.tick();
  const heartbeats = run.logged.filter(([event]) => event === "health.heartbeat");
  assert.equal(heartbeats.length, 1, "the cadence-th healthy probe emits exactly one heartbeat");
  const heartbeat = heartbeats[0];
  assert.ok(heartbeat !== undefined);
  const fields = heartbeat[1];
  assert.ok(fields !== undefined);
  assert.equal(fields["transport"], "answers");
  assert.equal(fields["runner"], "answers");
  assert.equal(fields["probes"], HEARTBEAT_PROBE_CADENCE);
  assert.equal(run.metrics.snapshot().heartbeats, 1);
  for (let i = 0; i < HEARTBEAT_PROBE_CADENCE; i += 1) {
    await run.tick();
  }
  assert.equal(run.metrics.snapshot().heartbeats, 2, "the next cadence emits the next heartbeat");
  const second = run.logged.filter(([event]) => event === "health.heartbeat")[1];
  assert.ok(second !== undefined);
  const secondFields = second[1];
  assert.ok(secondFields !== undefined);
  assert.equal(secondFields["probes"], HEARTBEAT_PROBE_CADENCE, "each heartbeat reports one cadence of probes behind it");
});

void test("heartbeat: a failed probe resets the cadence count", async (t) => {
  const outcomes: ProbeStep[] = [
    ...Array.from({ length: HEARTBEAT_PROBE_CADENCE - 1 }, () => "active" as const),
    "error",
  ];
  const run = arrange(t, undefined, outcomes, []);
  for (let i = 0; i < HEARTBEAT_PROBE_CADENCE - 1; i += 1) {
    await run.tick();
  }
  assert.equal(run.metrics.snapshot().heartbeats, 0);
  await run.tick();
  assert.equal(run.stateNow(), "error", "the failing probe moved the session to error");
  assert.equal(run.metrics.snapshot().heartbeats, 0, "no heartbeat spans a failure");
});

void test("revive: a probe failure opens and closes the audit pair and counts a success", async (t) => {
  const run = arrange(t, POLICY, ["error"], ["active"]);
  await run.tick();
  assert.equal(run.starts(), 1, "one restart attempt ran");
  assert.equal(run.stateNow(), "active");
  assert.deepEqual(run.waits, [5_000], "the first attempt waits one delay unit, as reattach did");
  assert.equal(run.audited.length, 2, "the revive wrote its audit pair");
  const begin = run.audited[0];
  const end = run.audited[1];
  assert.ok(begin !== undefined);
  assert.ok(end !== undefined);
  assert.equal(begin.tool, "revive.begin");
  assert.equal(begin.phase, "admission");
  assert.equal(begin.outcome, "ok");
  assert.equal(end.tool, "revive.end");
  assert.equal(end.phase, "result");
  assert.equal(end.outcome, "ok");
  assert.equal(begin.correlationId, end.correlationId, "the pair joins on one correlation id");
  assert.deepEqual(run.metrics.snapshot().revive, { attempts: 1, success: 1, failures: 0 });
  assert.ok(run.logged.some(([event]) => event === "health.revive"), "the revive closes with its log line");
});

void test("revive: exhausted attempts close the pair with the last failure code and count a failure", async (t) => {
  const run = arrange(t, POLICY, ["error"], ["error", "OPENSHELL_START_FAILED", "error"]);
  await run.tick();
  assert.equal(run.starts(), 3, "no fourth attempt runs");
  assert.equal(run.stateNow(), "error");
  assert.equal(run.audited.length, 2);
  const end = run.audited[1];
  assert.ok(end !== undefined);
  assert.equal(end.tool, "revive.end");
  assert.equal(end.outcome, "OPENSHELL_START_FAILED", "the end line carries the last attempt's code");
  assert.deepEqual(run.metrics.snapshot().revive, { attempts: 1, success: 0, failures: 1 });
});

void test("revive: an unknown outcome still closes the pair with AUDIT_OUTCOME_UNKNOWN", async (t) => {
  const run = arrange(t, POLICY, ["error"], ["error", "error", "error"]);
  await run.tick();
  assert.equal(run.starts(), 3);
  assert.equal(run.stateNow(), "error");
  assert.equal(run.audited.length, 2, "the revive wrote its audit pair");
  const begin = run.audited[0];
  const end = run.audited[1];
  assert.ok(begin !== undefined);
  assert.ok(end !== undefined);
  assert.equal(begin.tool, "revive.begin");
  assert.equal(end.tool, "revive.end");
  assert.equal(end.outcome, "AUDIT_OUTCOME_UNKNOWN");
  assert.equal(begin.correlationId, end.correlationId, "the pair joins on one correlation id");
  assert.deepEqual(run.metrics.snapshot().revive, { attempts: 1, success: 0, failures: 1 });
});

void test("revive: without a reattach policy nothing is audited or counted", async (t) => {
  const run = arrange(t, undefined, ["error"], ["active"]);
  await run.tick();
  assert.equal(run.starts(), 0);
  assert.equal(run.stateNow(), "error");
  assert.deepEqual(run.audited, []);
  assert.deepEqual(run.metrics.snapshot().revive, { attempts: 0, success: 0, failures: 0 });
});

void test("revive: a probe report of error against a session that already left error records nothing", async (t) => {
  const run = arrange(t, POLICY, ["stale-error"], ["active"]);
  await run.tick();
  assert.equal(run.starts(), 0, "no restart runs for a session that is not in error");
  assert.deepEqual(run.audited, []);
  assert.deepEqual(run.metrics.snapshot().revive, { attempts: 0, success: 0, failures: 0 });
});

void test("revive: while a revive is in flight the loop starts no second revive", async (t) => {
  const run = arrange(t, POLICY, ["error", "error"], ["hang"]);
  // Fire the first tick without awaiting its flush to completion: the revive begins and its
  // restart hangs, so the revive is in flight.
  await run.tick();
  assert.equal(run.starts(), 1, "the first revive began its restart");
  assert.equal(run.audited.length, 1, "revive.begin is written and the pair is still open");
  // The timer fires again while the revive is in flight: no second restart, no second begin.
  await run.tick();
  assert.equal(run.starts(), 1, "no second restart starts while a revive is in flight");
  assert.equal(run.audited.filter((entry) => entry.tool === "revive.begin").length, 1);
  run.releaseStart("active");
  await run.flush();
  assert.equal(run.stateNow(), "active");
  assert.equal(run.audited.length, 2, "the pair closes when the revive lands");
  const end = run.audited[1];
  assert.ok(end !== undefined);
  assert.equal(end.outcome, "ok");
  assert.deepEqual(run.metrics.snapshot().revive, { attempts: 1, success: 1, failures: 0 });
});

void test("SPE-47108: a probe that throws a typed cause logs it on health.probe_failed", async (t) => {
  const run = arrange(t, POLICY, [makeRealmError("WRITE_NOT_ATOMIC", "LOCK_CONFLICT")]);
  await run.tick();
  const line = run.logged.find(([event]) => event === "health.probe_failed");
  assert.ok(line !== undefined);
  const fields = line[1];
  assert.ok(fields !== undefined);
  assert.equal(fields["code"], "WRITE_NOT_ATOMIC");
  assert.equal(fields["causeCode"], "LOCK_CONFLICT");
  assert.equal(run.stateNow(), "error");
});

void test("SPE-47108: a probe that throws without a cause omits causeCode on health.probe_failed", async (t) => {
  const run = arrange(t, POLICY, ["WRITE_NOT_ATOMIC"]);
  await run.tick();
  const line = run.logged.find(([event]) => event === "health.probe_failed");
  assert.ok(line !== undefined);
  const fields = line[1];
  assert.ok(fields !== undefined);
  assert.equal(fields["code"], "WRITE_NOT_ATOMIC");
  assert.equal(Object.hasOwn(fields, "causeCode"), false, "an absent cause stays absent");
});
