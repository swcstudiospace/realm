// Session reconcile (SPE-51270): the daemon-side driver that creates a stranded session
// back from { state: "error", containerId: null }. The controller is a fake whose create
// follows a script; the backoff sleep is injected and only records, so no test waits.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AuditEntryInput } from "../../src/audit/log.js";
import { makeRealmError } from "../../src/core/errors.js";
import type { SessionRecord } from "../../src/contract/validate.js";
import type { RealmEvent } from "../../src/core/events.js";
import type { StateSnapshot } from "../../src/core/state-machine.js";
import { createMetrics, type Metrics } from "../../src/observe/metrics.js";
import type { Logger } from "../../src/observe/logger.js";
import type { RealmHandle } from "../../src/realm/compose.js";
import { SessionReconciler, runReconcileSeeds } from "../../src/daemon/reconcile.js";
import { LIFECYCLE_CONTRACT_VERSION } from "../../src/core/lifecycle-contract.js";

const SESSION_ID = "p0123456789ab";
const WORKSPACE = "/srv/workspace";

function snap(state: StateSnapshot["state"], reason = ""): StateSnapshot {
  return { contractVersion: LIFECYCLE_CONTRACT_VERSION, state, reason, lastTransitionAt: "2026-12-17T00:00:00.000Z" };
}

function record(containerId: string | null): SessionRecord {
  return {
    realmId: "7b1c2d3e-4f50-4a61-8b72-9c83d4e5f601",
    sessionId: SESSION_ID,
    workspaceRoot: WORKSPACE,
    state: "error",
    controlSocketPath: "/tmp/control.sock",
    containerId,
  };
}

interface FakeController {
  state: StateSnapshot;
  createCalls: string[];
  listeners: Set<(event: RealmEvent) => void>;
  emit(to: StateSnapshot["state"]): void;
}

function fakeHandle(script: (call: number) => Promise<StateSnapshot>): { handle: RealmHandle; controller: FakeController } {
  const controller: FakeController = {
    state: snap("error", "OPENSHELL_START_FAILED"),
    createCalls: [],
    listeners: new Set(),
    emit(to) {
      const event: RealmEvent = {
        type: "state.transition",
        sessionId: SESSION_ID,
        from: controller.state.state,
        to,
        reason: "",
        at: "2026-12-17T00:00:00.000Z",
      };
      controller.state = snap(to, controller.state.reason);
      for (const listener of [...controller.listeners]) {
        listener(event);
      }
    },
  };
  const handle = {
    controller: {
      events: {
        subscribe: (listener: (event: RealmEvent) => void) => {
          controller.listeners.add(listener);
          return () => {
            controller.listeners.delete(listener);
          };
        },
      },
      snapshot: () => controller.state,
      create: async (workspaceRoot: string) => {
        controller.createCalls.push(workspaceRoot);
        const next = await script(controller.createCalls.length);
        controller.state = next;
        return next;
      },
    },
  } as unknown as RealmHandle;
  return { handle, controller };
}

function requireAudit(audit: readonly AuditEntryInput[], index: number): AuditEntryInput {
  const entry = audit[index];
  if (entry === undefined) {
    throw new Error("expected an audit entry at index " + String(index));
  }
  return entry;
}

interface Harness {
  reconciler: SessionReconciler;
  controller: FakeController;
  metrics: Metrics;
  audit: AuditEntryInput[];
  logs: { level: string; event: string; fields: Record<string, unknown> | undefined }[];
  sleeps: number[];
}

function harness(
  script: (call: number) => Promise<StateSnapshot>,
  options: { delaysMs?: readonly number[]; containerId?: string | null; operationInFlight?: () => boolean } = {},
): Harness {
  const { handle, controller } = fakeHandle(script);
  const metrics = createMetrics({ now: () => new Date(), monotonicMs: () => 0 });
  const audit: AuditEntryInput[] = [];
  const logs: Harness["logs"] = [];
  const sleeps: number[] = [];
  const reconciler = new SessionReconciler({
    sessionId: SESSION_ID,
    handle,
    metrics,
    logger: {
      info: (event: string, fields?: Record<string, unknown>) => {
        logs.push({ level: "info", event, fields });
      },
      warn: (event: string, fields?: Record<string, unknown>) => {
        logs.push({ level: "warn", event, fields });
      },
    } as unknown as Logger,
    isStopping: () => false,
    operationInFlight: options.operationInFlight,
    loadRecord: () => record(options.containerId === undefined ? null : options.containerId),
    appendAudit: (entry) => {
      audit.push(entry);
    },
    policy: {
      delaysMs: options.delaysMs ?? [10, 30, 60],
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    },
  });
  return { reconciler, controller, metrics, audit, logs, sleeps };
}

void test("SPE-51270: a flight retries the transient class with backoff and recovers", async () => {
  const h = harness((call) => Promise.resolve(call < 3 ? snap("error", "OPENSHELL_START_FAILED") : snap("active")));
  const outcome = await h.reconciler.reconcile();
  assert.deepEqual(outcome, { ok: true });
  assert.equal(h.controller.createCalls.length, 3, "two failed creates, then the one that lands");
  assert.deepEqual(h.controller.createCalls, [WORKSPACE, WORKSPACE, WORKSPACE]);
  assert.deepEqual(h.sleeps, [10, 30], "the waits are the policy's first two delays");
  assert.equal(h.audit.length, 2, "one audit pair");
  assert.equal(requireAudit(h.audit, 0).tool, "reconcile.begin");
  assert.equal(requireAudit(h.audit, 0).phase, "admission");
  assert.equal(requireAudit(h.audit, 1).tool, "reconcile.end");
  assert.equal(requireAudit(h.audit, 1).phase, "result");
  assert.equal(requireAudit(h.audit, 1).outcome, "ok");
  assert.equal(requireAudit(h.audit, 0).correlationId, requireAudit(h.audit, 1).correlationId, "the pair joins on one correlation id");
  assert.deepEqual(h.metrics.snapshot().reconcile, { attempts: 1, success: 1, failures: 0 });
  assert.ok(h.logs.some((line) => line.event === "reconcile.recovered" && line.fields?.attempts === 3));
});

void test("SPE-51270: an exhausted flight is a named failure, accounted and left in error", async () => {
  const h = harness(() => Promise.resolve(snap("error", "OPENSHELL_START_FAILED")), { delaysMs: [10, 20] });
  const outcome = await h.reconciler.reconcile();
  assert.deepEqual(outcome, { ok: false, code: "OPENSHELL_START_FAILED" });
  assert.equal(h.controller.createCalls.length, 3, "the first attempt plus one per delay");
  assert.deepEqual(h.sleeps, [10, 20]);
  assert.equal(h.audit.length, 2);
  assert.equal(requireAudit(h.audit, 1).outcome, "OPENSHELL_START_FAILED", "the end line names the final code");
  assert.deepEqual(h.metrics.snapshot().reconcile, { attempts: 1, success: 0, failures: 1 });
  const exhausted = h.logs.find((line) => line.event === "reconcile.exhausted");
  assert.ok(exhausted !== undefined, "the exhaustion is logged");
  assert.equal((exhausted.fields ?? {}).code, "OPENSHELL_START_FAILED");
  assert.equal((exhausted.fields ?? {}).attempts, 3);
});

void test("SPE-51270: a code outside the transient class is terminal on first sight", async () => {
  const h = harness(() => Promise.resolve(snap("error", "POLICY_DENIED")));
  const outcome = await h.reconciler.reconcile();
  assert.deepEqual(outcome, { ok: false, code: "POLICY_DENIED" });
  assert.equal(h.controller.createCalls.length, 1, "no retry of a property of the request");
  assert.deepEqual(h.sleeps, []);
});

void test("SPE-51270: an already-active session runs no flight and records nothing", async () => {
  const h = harness(() => Promise.resolve(snap("active")));
  h.controller.state = snap("active");
  const outcome = await h.reconciler.reconcile();
  assert.deepEqual(outcome, { ok: true });
  assert.equal(h.controller.createCalls.length, 0);
  assert.equal(h.audit.length, 0);
  assert.deepEqual(h.metrics.snapshot().reconcile, { attempts: 0, success: 0, failures: 0 });
});

void test("SPE-51270: concurrent triggers share one flight", async () => {
  let release: ((snapshot: StateSnapshot) => void) | undefined;
  const h = harness(
    () =>
      new Promise<StateSnapshot>((resolve) => {
        release = resolve;
      }),
  );
  const first = h.reconciler.reconcile();
  const second = h.reconciler.reconcile();
  assert.equal(first, second, "the second trigger joins the flight in flight");
  release?.(snap("active"));
  assert.deepEqual(await first, { ok: true });
  assert.equal(h.controller.createCalls.length, 1);
});

void test("SPE-51270: a transition to error with a containerless record triggers a flight; one with a container does not", async () => {
  const driven = harness(() => Promise.resolve(snap("active")));
  driven.controller.emit("error");
  assert.deepEqual(await driven.reconciler.reconcile(), { ok: true }, "the event's flight is joined and completes");
  assert.equal(driven.controller.createCalls.length, 1);

  const named = harness(() => Promise.resolve(snap("active")), { containerId: "c-live" });
  named.controller.emit("error");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(named.controller.createCalls.length, 0, "a session naming a container is the reattach class, not this driver's");
  named.reconciler.dispose();
});

void test("SPE-51270: a stopping session is declined before the first create", async () => {
  const h = harness(() => Promise.resolve(snap("active")));
  h.controller.state = snap("stopping");
  const outcome = await h.reconciler.reconcile();
  assert.deepEqual(outcome, { ok: false, code: "REALM_STOPPING" });
  assert.equal(h.controller.createCalls.length, 0, "no create when already stopping");
});

void test("SPE-51270: a connecting first create waits through backoff and re-checks", async () => {
  const h = harness((call) => Promise.resolve(call === 1 ? snap("connecting") : snap("active")));
  const outcome = await h.reconciler.reconcile();
  assert.deepEqual(outcome, { ok: true });
  assert.equal(h.controller.createCalls.length, 2);
  assert.deepEqual(h.sleeps, [10]);
});

void test("SPE-51270: an uncatalogued failure after a retryable one is terminal, not masked", async () => {
  const h = harness((call) =>
    Promise.resolve(call === 1 ? snap("error", "OPENSHELL_START_FAILED") : call === 2 ? snap("error", "mystery-reason") : snap("active")),
  );
  const outcome = await h.reconciler.reconcile();
  assert.deepEqual(outcome, { ok: false, code: "SCHEMA_INVALID" });
  assert.equal(h.controller.createCalls.length, 2, "no retry of an uncatalogued failure");
  assert.deepEqual(h.sleeps, [10]);
});

void test("SPE-51270: a flight that sees only connecting snapshots reports contention, not a schema failure", async () => {
  const h = harness(() => Promise.resolve(snap("connecting")), { delaysMs: [10, 20] });
  const outcome = await h.reconciler.reconcile();
  assert.deepEqual(outcome, { ok: false, code: "LOCK_CONFLICT" });
  assert.equal(h.controller.createCalls.length, 3);
  assert.equal(requireAudit(h.audit, 1).outcome, "LOCK_CONFLICT");
});

void test("SPE-51270: a create that lands unbound is not reported as stopping", async () => {
  const h = harness(() => Promise.resolve(snap("unbound")));
  const outcome = await h.reconciler.reconcile();
  assert.deepEqual(outcome, { ok: false, code: "REALM_UNBOUND" });
  assert.equal(requireAudit(h.audit, 1).outcome, "REALM_UNBOUND");
});

void test("SPE-51270: runReconcileSeeds aggregates outcomes in seed order", async () => {
  const okH = harness(() => Promise.resolve(snap("active")));
  const badH = harness(() => Promise.resolve(snap("error", "OPENSHELL_START_FAILED")), { delaysMs: [] });
  const outcome = await runReconcileSeeds(["ok-session", "bad-session", "ghost-session"], (sessionId) =>
    sessionId === "ok-session" ? okH.reconciler : sessionId === "bad-session" ? badH.reconciler : undefined,
  );
  assert.equal(outcome.recovered, 1);
  assert.equal(outcome.failed, 2);
  assert.deepEqual(outcome.failureCodes, ["OPENSHELL_START_FAILED", "SCHEMA_INVALID"]);
  assert.deepEqual(outcome.failures, [
    { sessionId: "bad-session", code: "OPENSHELL_START_FAILED" },
    { sessionId: "ghost-session", code: "SCHEMA_INVALID" },
  ]);
});

void test("SPE-51270: a handover that throws for one seed fails that seed alone, with its own code", async () => {
  const okH = harness(() => Promise.resolve(snap("active")));
  const outcome = await runReconcileSeeds(["ok-session", "pin-session"], (sessionId) => {
    if (sessionId === "pin-session") {
      throw makeRealmError("POLICY_DENIED");
    }
    return okH.reconciler;
  });
  assert.equal(outcome.recovered, 1, "the healthy seed is still driven");
  assert.equal(outcome.failed, 1);
  assert.deepEqual(outcome.failureCodes, ["POLICY_DENIED"]);
  assert.deepEqual(outcome.failures, [{ sessionId: "pin-session", code: "POLICY_DENIED" }]);
});

void test("SPE-52838: a later transition to error while an operation holds the session lock never creates", async () => {
  const h = harness(() => Promise.resolve(snap("active")), { operationInFlight: () => true });
  h.controller.emit("error");
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  assert.equal(h.controller.createCalls.length, 0, "the up that hit the failure reports it; no create races it");
  assert.equal(h.audit.length, 0, "no reconcile audit pair");
  assert.deepEqual(h.metrics.snapshot().reconcile, { attempts: 0, success: 0, failures: 0 }, "no retry budget spent");
  assert.ok(h.logs.some((line) => line.event === "reconcile.skipped" && line.fields?.reason === "operation-in-flight"));
});

void test("SPE-52838: reconcile() while an operation holds the lock returns the skip outcome without creating", async () => {
  const h = harness(() => Promise.resolve(snap("active")), { operationInFlight: () => true });
  const outcome = await h.reconciler.reconcile();
  assert.deepEqual(outcome, { ok: false, code: "LOCK_CONFLICT" });
  assert.equal(h.controller.createCalls.length, 0);
  assert.equal(h.audit.length, 0);
});

void test("SPE-52838: a flight ends when an operation takes the session during its backoff", async () => {
  let held = false;
  const h = harness(
    () => {
      held = true;
      return Promise.resolve(snap("error", "OPENSHELL_START_FAILED"));
    },
    { operationInFlight: () => held },
  );
  const outcome = await h.reconciler.reconcile();
  assert.deepEqual(outcome, { ok: false, code: "OPENSHELL_START_FAILED" });
  assert.equal(h.controller.createCalls.length, 1, "no second create under the operation's lock");
});
