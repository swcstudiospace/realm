// A finished reconcile flight is an event (Realm 20, E19): realm.reconcile.completed under the flight's own correlation id, the one
// its reconcile.begin and reconcile.end audit lines carry. The controller is a fake whose create follows a script.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AuditEntryInput } from "../../src/audit/log.js";
import type { SessionRecord } from "../../src/contract/validate.js";
import { LIFECYCLE_CONTRACT_VERSION } from "../../src/core/lifecycle-contract.js";
import type { StateSnapshot } from "../../src/core/state-machine.js";
import { SessionReconciler } from "../../src/daemon/reconcile.js";
import type { EventEmitter } from "../../src/events/emitter.js";
import { createMetrics } from "../../src/observe/metrics.js";
import type { Logger } from "../../src/observe/logger.js";
import type { RealmHandle } from "../../src/realm/compose.js";

type EmitInput = Parameters<EventEmitter["emit"]>[0];

const SESSION_ID = "p0123456789ab";

function snap(state: StateSnapshot["state"], reason = ""): StateSnapshot {
  return { contractVersion: LIFECYCLE_CONTRACT_VERSION, state, reason, lastTransitionAt: "2026-12-17T00:00:00.000Z" };
}

function harness(script: (call: number) => StateSnapshot): { reconciler: SessionReconciler; emitted: EmitInput[]; audit: AuditEntryInput[] } {
  let current = snap("error", "OPENSHELL_START_FAILED");
  let calls = 0;
  const handle = {
    controller: {
      events: { subscribe: () => () => undefined },
      snapshot: () => current,
      create: () => {
        calls += 1;
        current = script(calls);
        return Promise.resolve(current);
      },
    },
  } as unknown as RealmHandle;
  const emitted: EmitInput[] = [];
  const events: EventEmitter = {
    emit: (input) => {
      emitted.push(input);
    },
    emitDraft: () => undefined,
    attachBus: () => () => undefined,
  };
  const audit: AuditEntryInput[] = [];
  const record: SessionRecord = {
    realmId: "7b1c2d3e-4f50-4a61-8b72-9c83d4e5f601",
    sessionId: SESSION_ID,
    workspaceRoot: "/srv/workspace",
    state: "error",
    controlSocketPath: "/tmp/control.sock",
    containerId: null,
  };
  const reconciler = new SessionReconciler({
    sessionId: SESSION_ID,
    handle,
    metrics: createMetrics({ now: () => new Date(0), monotonicMs: () => 0 }),
    logger: { info: () => undefined, warn: () => undefined } as unknown as Logger,
    events,
    isStopping: () => false,
    loadRecord: () => record,
    appendAudit: (entry) => {
      audit.push(entry);
    },
    policy: { delaysMs: [1, 1], sleep: () => Promise.resolve() },
  });
  return { reconciler, emitted, audit };
}

void test("a recovered flight emits one realm.reconcile.completed success under the audit pair's correlation id", async () => {
  const h = harness((call) => (call < 2 ? snap("error", "OPENSHELL_START_FAILED") : snap("active")));
  assert.deepEqual(await h.reconciler.reconcile(), { ok: true });
  assert.equal(h.emitted.length, 1);
  const event = h.emitted[0];
  assert.ok(event !== undefined);
  assert.equal(event.name, "realm.reconcile.completed");
  assert.equal(event.sessionId, SESSION_ID);
  assert.deepEqual(event.payload, { outcome: "success", attempts: 2 });
  const begin = h.audit[0];
  assert.ok(begin !== undefined);
  assert.equal(event.correlationId, begin.correlationId);
});

void test("an exhausted flight emits a failure carrying the final catalogue code and the attempts made", async () => {
  const h = harness(() => snap("error", "OPENSHELL_START_FAILED"));
  assert.deepEqual(await h.reconciler.reconcile(), { ok: false, code: "OPENSHELL_START_FAILED" });
  assert.equal(h.emitted.length, 1);
  assert.deepEqual(h.emitted[0]?.payload, { outcome: "failure", code: "OPENSHELL_START_FAILED", attempts: 3 });
});

void test("a session that is already active runs no flight and emits nothing", async () => {
  const h = harness(() => snap("active"));
  // The fake starts in error; recover it first, then a second trigger finds it active.
  await h.reconciler.reconcile();
  const before = h.emitted.length;
  await h.reconciler.reconcile();
  assert.equal(h.emitted.length, before);
});
