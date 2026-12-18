// Session-refresh dispatch of the daemon health loop (session-refresh contract). When the typed policy knob is "on",
// a probe failure whose classifier verdict is "refresh" swaps the container through controller.refresh with
// refresh.attempts/success/failures recorded around the call; hydrate and transient verdicts keep the existing
// reattach path. When the knob is off or absent, behavior is exactly today's: reattach only, no refresh call, no
// refresh audit, no refresh metrics. The interval timer and the waits are fakes, so no test sleeps.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeRealmError, type ErrorCode } from "../../src/core/errors.js";
import type { StateSnapshot } from "../../src/core/state-machine.js";
import {
  refreshInputOfSnapshot,
  refreshInputOfThrown,
  SessionHealth,
  type SessionRefreshPolicy,
} from "../../src/daemon/sessions.js";
import { IDENTITY_DENIED, type ClassifyProbeFailureInput } from "../../src/lifecycle/refresh-classify.js";
import { createMetrics, type Metrics } from "../../src/observe/metrics.js";
import type { Logger } from "../../src/observe/logger.js";
import { IDENTITY_DENIED_CAUSE } from "../../src/runtime/session-execution.js";
import type { RealmHandle } from "../../src/realm/compose.js";
import { LIFECYCLE_CONTRACT_VERSION } from "../../src/core/lifecycle-contract.js";

type StateName = StateSnapshot["state"];

const AT = "2026-11-16T10:00:00.000Z";

function snapshotOf(state: StateName, reason: string): StateSnapshot {
  return { contractVersion: LIFECYCLE_CONTRACT_VERSION, state, reason, lastTransitionAt: AT };
}

interface Arrangement {
  readonly tick: () => Promise<void>;
  readonly refreshCalls: readonly ClassifyProbeFailureInput[];
  readonly starts: () => number;
  readonly waits: readonly number[];
  readonly logged: readonly string[];
  readonly probeFailures: readonly ErrorCode[];
  readonly metrics: Metrics;
  readonly stateDir: string;
}

interface ArrangeProbe {
  // Resolves with the session in this state and reason. Absent throws thrown instead.
  readonly snapshot?: StateSnapshot;
  readonly thrown?: unknown;
  // The denial the failed probe carried, as the controller's epoch-keyed
  // record reports it. Absent reads as none, like a stub from before the link.
  readonly denial?: typeof IDENTITY_DENIED | null;
}

function arrange(
  t: TestContext,
  probe: ArrangeProbe,
  options: {
    readonly refresh?: "off" | "on";
    readonly refreshResolve?: StateName;
    readonly refreshReject?: ErrorCode;
    readonly restartResolve?: StateName;
  } = {},
): Arrangement {
  let state: StateName = "active";
  let startCalls = 0;
  const listeners: ((event: { type: "state.transition"; from: StateName; to: StateName; reason: string }) => void)[] = [];
  const logged: string[] = [];
  const probeFailures: ErrorCode[] = [];
  const callback: { current: (() => void) | undefined } = { current: undefined };
  t.mock.method(globalThis, "setInterval", (fn: () => void): NodeJS.Timeout => {
    callback.current = fn;
    return setTimeout(() => undefined, 2 ** 31 - 1);
  });
  t.mock.method(globalThis, "clearInterval", (handle: NodeJS.Timeout): void => {
    clearTimeout(handle);
  });
  const stateDir = mkdtempSync(join(tmpdir(), "realm-health-refresh-"));
  t.after(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });
  const controller = {
    events: {
      subscribe: (listener: (event: { type: "state.transition"; from: StateName; to: StateName; reason: string }) => void): (() => void) => {
        listeners.push(listener);
        return () => undefined;
      },
    },
    snapshot: (): StateSnapshot => snapshotOf(state, "reason"),
    denialCause: (): typeof IDENTITY_DENIED | null => probe.denial ?? null,
    probe: (): Promise<StateSnapshot> => {
      if (probe.thrown !== undefined) {
        // The controller moves the session to error before a port failure
        // escapes as a throw, so the stub does the same: a denial throw
        // arrives with the session already in error.
        state = "error";
        throw probe.thrown instanceof Error ? probe.thrown : new Error("probe threw non-error value");
      }
      const next = probe.snapshot ?? snapshotOf("error", "probe failed");
      state = next.state;
      return Promise.resolve(next);
    },
  };
  const refreshCalls: ClassifyProbeFailureInput[] = [];
  const waits: number[] = [];
  const metrics = createMetrics({ now: () => new Date(AT), monotonicMs: () => 0 });
  const logger = {
    info: (event: string): void => {
      logged.push(event);
    },
    warn: (event: string): void => {
      logged.push(event);
    },
  } as unknown as Logger;
  const refresh: SessionRefreshPolicy | undefined =
    options.refresh === undefined
      ? undefined
      : {
          sessionRefresh: options.refresh,
          refresh: (input: ClassifyProbeFailureInput): Promise<StateSnapshot> => {
            refreshCalls.push(input);
            if (options.refreshReject !== undefined) {
              return Promise.reject(makeRealmError(options.refreshReject));
            }
            state = options.refreshResolve ?? "active";
            return Promise.resolve(snapshotOf(state, "refresh"));
          },
        };
  const health = new SessionHealth({
    sessionId: "s",
    handle: { controller } as unknown as RealmHandle,
    metrics,
    logger,
    isStopping: (): boolean => false,
    onProbeFailure: (code: ErrorCode): void => {
      probeFailures.push(code);
    },
    upIdOf: () => undefined,
    reattach: {
      attempts: 2,
      delayMs: 1_000,
      restart: (): Promise<StateSnapshot> => {
        startCalls += 1;
        state = options.restartResolve ?? "active";
        return Promise.resolve(snapshotOf(state, "start"));
      },
      sleep: (ms: number): Promise<void> => {
        waits.push(ms);
        return Promise.resolve();
      },
    },
    refresh,
  });
  t.after(() => {
    health.dispose();
  });
  // The session is in service, so the loop arms its timer.
  for (const listener of listeners) {
    listener({ type: "state.transition", from: "connecting", to: "active", reason: "up" });
  }
  return {
    tick: async () => {
      assert.ok(callback.current, "the health loop armed its timer");
      callback.current();
      // Flush the tick's microtask chain (probe, dispatch, refresh/reattach).
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
    refreshCalls,
    starts: () => startCalls,
    waits,
    logged,
    probeFailures,
    metrics,
    stateDir,
  };
}

void test("refresh: knob off keeps parity with today — reattach runs, refresh is never called, nothing is audited or counted", async (t) => {
  const run = arrange(t, { snapshot: snapshotOf("error", "probe failed") }, { refresh: "off" });
  await run.tick();
  assert.equal(run.starts(), 1, "the existing reattach still runs");
  assert.deepEqual(run.waits, [1_000]);
  assert.deepEqual(run.refreshCalls, [], "no refresh call");
  assert.equal(run.metrics.snapshot().refresh?.attempts ?? 0, 0);
  assert.equal(run.metrics.snapshot().refresh?.success ?? 0, 0);
  assert.equal(run.metrics.snapshot().refresh?.failures ?? 0, 0);
  assert.equal(existsSync(join(run.stateDir, "audit")), false, "no audit file");
});

void test("refresh: absent dispatch keeps parity with today — a non-denial throw reports and restarts nothing", async (t) => {
  const run = arrange(t, { thrown: makeRealmError("AGENTOS_CRASH_LOOP") });
  await run.tick();
  assert.deepEqual(run.probeFailures, ["AGENTOS_CRASH_LOOP"]);
  assert.deepEqual(run.refreshCalls, [], "no refresh call");
  assert.equal(run.starts(), 0, "the catch path still runs no reattach");
});

void test("refresh: knob on with a denial snapshot dispatches refresh with metrics and skips reattach", async (t) => {
  const run = arrange(t, { snapshot: snapshotOf("error", IDENTITY_DENIED) }, { refresh: "on" });
  await run.tick();
  assert.equal(run.refreshCalls.length, 1);
  const call = run.refreshCalls[0];
  assert.ok(call);
  assert.equal(call.denialCode, IDENTITY_DENIED);
  assert.equal(call.gatewayAnswers, true);
  assert.equal(run.starts(), 0, "hydrate/transient restart does not run on the refresh path");
  assert.ok(run.logged.includes("health.refresh"));
  const refresh = run.metrics.snapshot().refresh;
  assert.deepEqual(refresh, { attempts: 1, success: 1, failures: 0 });
});

void test("refresh: knob on with a denial-carrying probe failure dispatches refresh from the recorded cause", async (t) => {
  // The live shape: the snapshot reason stays the error code while the
  // controller's epoch-keyed record carries the denial the probe failure had.
  const run = arrange(t, { snapshot: snapshotOf("error", "REALM_NOT_ACTIVE"), denial: IDENTITY_DENIED }, { refresh: "on" });
  await run.tick();
  assert.equal(run.refreshCalls.length, 1);
  const call = run.refreshCalls[0];
  assert.ok(call);
  assert.deepEqual(call, { probeOutcome: null, gatewayAnswers: true, denialCode: IDENTITY_DENIED });
  assert.equal(run.starts(), 0, "hydrate/transient restart does not run on the refresh path");
  assert.deepEqual(run.metrics.snapshot().refresh, { attempts: 1, success: 1, failures: 0 });
});

void test("refresh: knob on with a causeless probe failure keeps the existing routing — reattach, no refresh", async (t) => {
  // No denial recorded: the builder output matches today's exactly, so a
  // causeless failure reattaches and never swaps.
  const run = arrange(t, { snapshot: snapshotOf("error", "REALM_NOT_ACTIVE"), denial: null }, { refresh: "on" });
  await run.tick();
  assert.deepEqual(run.refreshCalls, [], "transient verdicts never call refresh");
  assert.equal(run.starts(), 1, "the existing reattach still runs");
  assert.deepEqual(run.metrics.snapshot().refresh, { attempts: 0, success: 0, failures: 0 });
});

void test("refresh: knob on with a denial throw dispatches refresh and still reports the probe failure", async (t) => {
  const run = arrange(
    t,
    { thrown: makeRealmError("REALM_NOT_ACTIVE", IDENTITY_DENIED_CAUSE) },
    { refresh: "on" },
  );
  await run.tick();
  assert.deepEqual(run.probeFailures, ["REALM_NOT_ACTIVE"]);
  assert.equal(run.refreshCalls.length, 1);
  assert.equal(run.refreshCalls[0]?.denialCode, IDENTITY_DENIED);
  assert.equal(run.starts(), 0);
  assert.deepEqual(run.metrics.snapshot().refresh, { attempts: 1, success: 1, failures: 0 });
});

void test("refresh: knob on with a non-denial failure keeps the existing routing — reattach, no refresh", async (t) => {
  const run = arrange(t, { snapshot: snapshotOf("error", "probe failed") }, { refresh: "on" });
  await run.tick();
  assert.deepEqual(run.refreshCalls, [], "transient verdicts never call refresh");
  assert.equal(run.starts(), 1, "the existing reattach still runs");
  assert.deepEqual(run.waits, [1_000], "delays untouched");
  assert.deepEqual(run.metrics.snapshot().refresh, { attempts: 0, success: 0, failures: 0 });
});

void test("refresh: knob on with a non-denial throw calls neither refresh nor restart", async (t) => {
  const run = arrange(t, { thrown: makeRealmError("AGENTOS_CRASH_LOOP") }, { refresh: "on" });
  await run.tick();
  assert.deepEqual(run.refreshCalls, []);
  assert.equal(run.starts(), 0);
  assert.deepEqual(run.metrics.snapshot().refresh, { attempts: 0, success: 0, failures: 0 });
});

void test("refresh: a rejected swap records a failure and does not fall back to reattach", async (t) => {
  const run = arrange(
    t,
    { snapshot: snapshotOf("error", IDENTITY_DENIED) },
    { refresh: "on", refreshReject: "OPENSHELL_START_FAILED" },
  );
  await run.tick();
  assert.equal(run.refreshCalls.length, 1);
  assert.ok(run.logged.includes("health.refresh_failed"));
  assert.equal(run.starts(), 0, "the swap owns the outcome");
  assert.deepEqual(run.metrics.snapshot().refresh, { attempts: 1, success: 0, failures: 1 });
});

void test("refresh: a swap that leaves the session in error records a failure", async (t) => {
  const run = arrange(
    t,
    { snapshot: snapshotOf("error", IDENTITY_DENIED) },
    { refresh: "on", refreshResolve: "error" },
  );
  await run.tick();
  assert.deepEqual(run.metrics.snapshot().refresh, { attempts: 1, success: 0, failures: 1 });
});

void test("refresh inputs: snapshots mark unhealthy outcomes and denials; throws need the denial cause", () => {
  assert.deepEqual(refreshInputOfSnapshot(snapshotOf("error", "probe failed")), {
    probeOutcome: "unhealthy",
    gatewayAnswers: null,
    denialCode: null,
  });
  assert.deepEqual(refreshInputOfSnapshot(snapshotOf("error", IDENTITY_DENIED)), {
    probeOutcome: null,
    gatewayAnswers: true,
    denialCode: IDENTITY_DENIED,
  });
  assert.deepEqual(refreshInputOfSnapshot(snapshotOf("error", "AGENTOS_CRASH_LOOP")), {
    probeOutcome: null,
    gatewayAnswers: null,
    denialCode: "AGENTOS_CRASH_LOOP",
  });
  assert.deepEqual(refreshInputOfThrown(makeRealmError("REALM_NOT_ACTIVE", IDENTITY_DENIED_CAUSE)), {
    probeOutcome: null,
    gatewayAnswers: true,
    denialCode: IDENTITY_DENIED,
  });
  assert.deepEqual(refreshInputOfThrown(makeRealmError("AGENTOS_CRASH_LOOP")), {
    probeOutcome: null,
    gatewayAnswers: null,
    denialCode: "AGENTOS_CRASH_LOOP",
  });
});

void test("refresh inputs: a recorded denial proves the gateway answered; absent keeps today's shape", () => {
  // The live denial shape: the reason stays the error code while the recorded
  // cause arrives alongside. The listing stays unknown — the daemon holds no
  // sandbox-listing signal — so the verdict rests on the denial alone.
  assert.deepEqual(refreshInputOfSnapshot(snapshotOf("error", "REALM_NOT_ACTIVE"), IDENTITY_DENIED), {
    probeOutcome: null,
    gatewayAnswers: true,
    denialCode: IDENTITY_DENIED,
  });
  // An unhealthy container with a recorded denial still proves the gateway
  // answered; the denial dominates the listing the same way.
  assert.deepEqual(refreshInputOfSnapshot(snapshotOf("error", "probe failed"), IDENTITY_DENIED), {
    probeOutcome: "unhealthy",
    gatewayAnswers: true,
    denialCode: IDENTITY_DENIED,
  });
  // Absent or null reads as no denial: the output matches today's exactly.
  assert.deepEqual(refreshInputOfSnapshot(snapshotOf("error", "REALM_NOT_ACTIVE")), {
    probeOutcome: null,
    gatewayAnswers: null,
    denialCode: "REALM_NOT_ACTIVE",
  });
  assert.deepEqual(refreshInputOfSnapshot(snapshotOf("error", "REALM_NOT_ACTIVE"), null), {
    probeOutcome: null,
    gatewayAnswers: null,
    denialCode: "REALM_NOT_ACTIVE",
  });
});
