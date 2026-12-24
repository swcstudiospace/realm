// The drift sentinel's lifecycle and coverage (Realm 20 E11, FF-H-8 and FF-H-10): persisted reports follow the session's life, a fresh
// session is observed at once, the warm pool is observed, and a drift that was observed is proposed for reprovisioning.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuditEntryInput } from "../../src/audit/log.js";
import type { State } from "../../src/core/states.js";
import type { ContainerObservation, DriftObserver } from "../../src/health/drift-observer.js";
import { readDriftReport } from "../../src/health/drift-store.js";
import { startHealthMonitor, type HealthMonitor } from "../../src/health/monitor.js";
import type { PoolScan } from "../../src/health/drift-proposal.js";
import { createLogger } from "../../src/observe/logger.js";
import { createMetrics } from "../../src/observe/metrics.js";
import { BASELINE, IMAGE_DIGEST, POLICY_DIGEST, policyWithHealth, TOOLCHAINS_LABEL } from "../support/health-fixtures.js";

const START = 1_000_000;
const CLEAN: ContainerObservation = { imageDigest: IMAGE_DIGEST, toolchainsLabel: TOOLCHAINS_LABEL, hardeningFailures: [] };
const POOL_IMAGE = `registry.example/realm@${IMAGE_DIGEST}`;

interface Session {
  readonly sessionId: string;
  readonly state: State;
  readonly workspaceRoot: string;
}

interface Rig {
  readonly monitor: HealthMonitor;
  readonly stateDir: string;
  readonly sessions: Session[];
  readonly audits: AuditEntryInput[];
  readonly events: { name: string; sessionId: string; payload: Readonly<Record<string, unknown>> }[];
  readonly observed: string[];
  container: ContainerObservation;
  pool: PoolScan;
}

function rig(t: TestContext): Rig {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-drift-coverage-")));
  t.after(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });
  const audits: AuditEntryInput[] = [];
  const events: Rig["events"] = [];
  const observed: string[] = [];
  const sessions: Session[] = [{ sessionId: "p1", state: "active", workspaceRoot: "/srv/work" }];
  const state: { container: ContainerObservation; pool: PoolScan } = { container: CLEAN, pool: { valid: [], malformedIds: [] } };
  const observer: DriftObserver = {
    observe: (session) => {
      observed.push(session.sessionId);
      return Promise.resolve(state.container);
    },
  };
  const monitor = startHealthMonitor({
    policy: policyWithHealth({ windowMs: 60_000 }),
    stateDir,
    metrics: createMetrics({ now: () => new Date(START), monotonicMs: () => 0 }),
    logger: createLogger({ sink: { write: () => true }, level: "debug", now: () => new Date(START) }),
    nowMs: () => START,
    intervalMs: 3_600_000,
    driftIntervalMs: 3_600_000,
    sessions: () => sessions,
    drift: {
      baseline: BASELINE,
      observer,
      policyDigestNow: () => POLICY_DIGEST,
      pool: { scan: () => state.pool, image: POOL_IMAGE, maxAgeMs: () => 300_000 },
    },
    heal: () => Promise.resolve({ outcome: "ok", healthy: true }),
    audit: (entry) => {
      audits.push(entry);
    },
    events: {
      emit: (event) => {
        events.push({ name: event.name, sessionId: event.sessionId, payload: event.payload });
      },
    },
    isStopping: () => false,
  });
  t.after(() => {
    monitor.stop();
  });
  return {
    monitor,
    stateDir,
    sessions,
    audits,
    events,
    observed,
    get container() {
      return state.container;
    },
    set container(value) {
      state.container = value;
    },
    get pool() {
      return state.pool;
    },
    set pool(value) {
      state.pool = value;
    },
  };
}

function proposals(r: Rig): Rig["events"] {
  return r.events.filter((event) => event.name === "realm.drift.reprovision.proposed");
}

void test("FF-H-8: the persisted report of a session the daemon no longer holds is removed, so no reader takes it for a live environment", async (t) => {
  const r = rig(t);
  await r.monitor.observeDrift();
  assert.equal(readDriftReport(r.stateDir, "p1").status, "present");
  r.sessions.length = 0;
  await r.monitor.observeDrift();
  assert.deepEqual(readDriftReport(r.stateDir, "p1"), { status: "absent" });
});

void test("FF-H-8: a session held but unbound or stopping loses its report, and one still connecting keeps it", async (t) => {
  const r = rig(t);
  const hold = (state: State): void => {
    r.sessions[0] = { sessionId: "p1", state, workspaceRoot: "/srv/work" };
  };
  await r.monitor.observeDrift();
  hold("connecting");
  await r.monitor.observeDrift();
  assert.equal(readDriftReport(r.stateDir, "p1").status, "present", "connecting");
  hold("unbound");
  await r.monitor.observeDrift();
  assert.deepEqual(readDriftReport(r.stateDir, "p1"), { status: "absent" }, "unbound");
  hold("active");
  await r.monitor.observeDrift();
  assert.equal(readDriftReport(r.stateDir, "p1").status, "present", "an active session is observed again");
  hold("stopping");
  await r.monitor.observeDrift();
  assert.deepEqual(readDriftReport(r.stateDir, "p1"), { status: "absent" }, "stopping");
});

void test("FF-H-8: the health sweep removes the report of a session that left the registry", async (t) => {
  const r = rig(t);
  await r.monitor.observeDrift();
  r.sessions.length = 0;
  await r.monitor.evaluate();
  assert.deepEqual(readDriftReport(r.stateDir, "p1"), { status: "absent" });
  assert.deepEqual(r.monitor.summaryOf("p1"), {});
});

void test("FF-H-8: a session that has just become active is observed at once, without waiting for the sentinel's next pass", async (t) => {
  const r = rig(t);
  assert.deepEqual(readDriftReport(r.stateDir, "p1"), { status: "absent" });
  await r.monitor.observeNow("p1");
  assert.deepEqual(r.observed, ["p1"]);
  assert.equal(readDriftReport(r.stateDir, "p1").status, "present");
  assert.equal(r.monitor.summaryOf("p1").drift?.drifted, false);
  await r.monitor.observeNow("unknown");
  r.sessions[0] = { sessionId: "p1", state: "connecting", workspaceRoot: "/srv/work" };
  await r.monitor.observeNow("p1");
  assert.deepEqual(r.observed, ["p1"], "only a held, active session is observed");
});

void test("FF-H-10: an observed drift is proposed for reprovisioning once, with the grounds and the action", async (t) => {
  const r = rig(t);
  r.container = { ...CLEAN, imageDigest: `sha256:${"9".repeat(64)}` };
  await r.monitor.observeDrift();
  const [proposal] = proposals(r);
  assert.ok(proposal);
  assert.equal(proposals(r).length, 1);
  assert.equal(proposal.sessionId, "p1");
  assert.equal(proposal.payload["target"], "session");
  assert.deepEqual(proposal.payload["grounds"], ["image"]);
  assert.match(String(proposal.payload["action"]), /realm down, then realm up/);
  await r.monitor.observeDrift();
  assert.equal(proposals(r).length, 1, "a drift that persists is not proposed again");
});

void test("FF-H-10: what could not be observed is drift but no ground to reprovision", async (t) => {
  const r = rig(t);
  r.container = { imageDigest: undefined, toolchainsLabel: undefined, hardeningFailures: undefined };
  await r.monitor.observeDrift();
  assert.equal(r.monitor.summaryOf("p1").drift?.drifted, true);
  assert.equal(proposals(r).length, 0);
});

void test("FF-H-10: the warm pool is observed: a slot for another image is audited once and proposed, and clearing it is audited", async (t) => {
  const r = rig(t);
  r.sessions.length = 0;
  r.pool = { valid: [{ slotId: "wa00000000aa", createdAtMs: START, readyAtMs: START, image: "registry.example/realm@sha256:other" }], malformedIds: [] };
  await r.monitor.observeDrift();
  assert.deepEqual(r.audits.map((entry) => [entry.sessionId, entry.tool]), [["daemon", "drift.detected.pool"]]);
  const [proposal] = proposals(r);
  assert.ok(proposal);
  assert.equal(proposals(r).length, 1);
  assert.equal(proposal.sessionId, "daemon");
  assert.equal(proposal.payload["target"], "pool");
  assert.deepEqual(proposal.payload["subjects"], ["wa00000000aa"]);
  assert.deepEqual(proposal.payload["grounds"], ["image-changed"]);
  assert.equal(r.audits[0]?.sha256, proposal.payload["digest"]);
  await r.monitor.observeDrift();
  assert.equal(r.audits.length, 1, "a finding that persists is not reported again");
  assert.equal(proposals(r).length, 1);
  r.pool = { valid: [], malformedIds: [] };
  await r.monitor.observeDrift();
  assert.deepEqual(r.audits.map((entry) => entry.tool), ["drift.detected.pool", "drift.cleared.pool"]);
});

void test("FF-H-10: a slot past its readiness window is a finding too", async (t) => {
  const r = rig(t);
  r.sessions.length = 0;
  r.pool = { valid: [{ slotId: "wa00000000aa", createdAtMs: START, readyAtMs: START - 400_000, image: POOL_IMAGE }], malformedIds: [] };
  await r.monitor.observeDrift();
  assert.deepEqual(r.audits.map((entry) => entry.tool), ["drift.detected.pool"]);
  assert.equal(proposals(r).length, 1);
});
