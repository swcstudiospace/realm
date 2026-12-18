// Startup reconcile seed (SPE-51270): runStartupMaintenance hands the reap's kept records
// and the adopted sessions hydration left behind to the reconcile seed dep, and the report
// names what the handover recovered and what it did not. The maintenance runs over a
// scratch state directory with injected reap/hydrate seams, as the D-1409 tests do.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import type { Policy } from "../../src/contract/validate.js";
import { loadPolicyFile } from "../../src/core/policy.js";
import { makeRealmError } from "../../src/core/errors.js";
import type { StateSnapshot } from "../../src/core/state-machine.js";
import { runStartupMaintenance, type StartupReport } from "../../src/daemon/startup.js";
import { bindingLockPathOf } from "../../src/session/paths.js";
import { currentBootId, startTicksOf } from "../../src/session/proc-identity.js";
import { SessionStore } from "../../src/session/store.js";
import { LIFECYCLE_CONTRACT_VERSION } from "../../src/core/lifecycle-contract.js";

const KEPT = "p0123456789ab";
const ADOPTED = "p0123456789cd";
const REALM_ID = "7b1c2d3e-4f50-4a61-8b72-9c83d4e5f601";

const scratchDirs: string[] = [];
after(() => {
  for (const dir of scratchDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface Fixture {
  base: string;
  ws: string;
  stateDir: string;
  store: SessionStore;
  policy: Policy;
}

// A state dir holding two records: KEPT, bound by a live binding lock but naming a
// container no candidate names (the reap keeps it), and ADOPTED, naming a live candidate
// (the reap adopts it; the injected hydrate decides whether it joins the seed).
function fixture(): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-startup-seed-")));
  scratchDirs.push(base);
  const ws = join(base, "ws");
  const stateDir = join(base, "state");
  mkdirSync(ws, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const policyPath = join(base, "policy.json");
  writeFileSync(policyPath, JSON.stringify({ mode: "advisory", workspaceRoots: [ws] }));
  const store = new SessionStore(stateDir);
  store.save(
    { realmId: REALM_ID, sessionId: KEPT, workspaceRoot: ws, state: "error", controlSocketPath: join(base, "kept.sock"), containerId: "c-gone" },
    null,
  );
  store.save(
    { realmId: REALM_ID, sessionId: ADOPTED, workspaceRoot: ws, state: "error", controlSocketPath: join(base, "adopted.sock"), containerId: "c-live" },
    null,
  );
  const lockPath = bindingLockPathOf(stateDir, KEPT);
  mkdirSync(dirname(lockPath), { recursive: true });
  writeFileSync(
    lockPath,
    `${JSON.stringify({
      schema: 1,
      pid: process.pid,
      startTicks: String(startTicksOf(process.pid) ?? 0),
      bootId: currentBootId() ?? "",
      sessionId: KEPT,
      dev: 1,
      ino: 2,
    })}\n`,
  );
  return { base, ws, stateDir, store, policy: loadPolicyFile(policyPath) };
}

function snap(state: StateSnapshot["state"], reason = ""): StateSnapshot {
  return { contractVersion: LIFECYCLE_CONTRACT_VERSION, state, reason, lastTransitionAt: "2026-12-17T00:00:00.000Z" };
}

async function runMaintenance(
  f: Fixture,
  overrides: Partial<Parameters<typeof runStartupMaintenance>[0]>,
): Promise<StartupReport> {
  const reports: StartupReport[] = [];
  await runStartupMaintenance({
    store: f.store,
    reap: {
      listCandidates: () =>
        Promise.resolve([{ containerId: "c-live", labels: { "openshell.managed": "true" }, inspection: { ok: true, inspect: {} } }]),
      verdict: () => ({ ok: true }),
      remove: () => Promise.resolve(),
      listSurvivors: () => Promise.resolve(["c-live"]),
    },
    hydrate: () => Promise.resolve(snap("active")),
    serve: () => undefined,
    pending: new Set<string>(),
    policy: f.policy,
    stateDir: f.stateDir,
    now: () => Date.now(),
    monotonicNow: () => performance.now(),
    budgetMs: 60_000,
    onReport: (report) => {
      reports.push(report);
    },
    ...overrides,
  });
  assert.equal(reports.length, 1, "the maintenance reported once");
  const report = reports[0];
  assert.ok(report !== undefined);
  return report;
}

void test("SPE-51270: kept records and failed hydrations are seeded, and the report names the outcome", async () => {
  const f = fixture();
  const seeded: string[] = [];
  const report = await runMaintenance(f, {
    // Hydration leaves the adopted session in error, so it joins the seed behind the kept record.
    hydrate: () => Promise.resolve(snap("error", "OPENSHELL_START_FAILED")),
    reconcileSeed: (sessionIds) => {
      seeded.push(...sessionIds);
      return Promise.resolve({
        recovered: 1,
        failed: 1,
        failureCodes: ["OPENSHELL_START_FAILED"],
        failures: [{ sessionId: ADOPTED, code: "OPENSHELL_START_FAILED" }],
      });
    },
  });
  assert.deepEqual(seeded, [KEPT, ADOPTED], "kept first, then the hydration failure");
  assert.equal(report.reconciled, 1);
  assert.equal(report.reconcileFailed, 1);
  assert.deepEqual(report.reconcileFailureCodes, ["OPENSHELL_START_FAILED"]);
  assert.deepEqual(report.reconcileFailures, [`${ADOPTED} OPENSHELL_START_FAILED`], "the failed seed is named per session");
});

void test("SPE-51270: a session hydration leaves active is not seeded", async () => {
  const f = fixture();
  const seeded: string[] = [];
  const report = await runMaintenance(f, {
    hydrate: () => Promise.resolve(snap("active")),
    reconcileSeed: (sessionIds) => {
      seeded.push(...sessionIds);
      return Promise.resolve({ recovered: 1, failed: 0, failureCodes: [], failures: [] });
    },
  });
  assert.deepEqual(seeded, [KEPT], "only the kept record is seeded");
  assert.equal(report.reconciled, 1);
  assert.equal(report.reconcileFailed, 0);
  assert.deepEqual(report.reconcileFailureCodes, []);
  assert.deepEqual(report.reconcileFailures, []);
});

void test("SPE-51270: without a reconcileSeed dep the report's reconcile fields are zero", async () => {
  const f = fixture();
  const report = await runMaintenance(f, {
    hydrate: () => Promise.resolve(snap("error", "OPENSHELL_START_FAILED")),
  });
  assert.equal(report.reconciled, 0);
  assert.equal(report.reconcileFailed, 0);
  assert.deepEqual(report.reconcileFailureCodes, []);
  assert.deepEqual(report.reconcileFailures, []);
});

void test("SPE-51270: a handover that throws fails every seed with its code, named in the report", async () => {
  const f = fixture();
  const report = await runMaintenance(f, {
    hydrate: () => Promise.resolve(snap("error", "OPENSHELL_START_FAILED")),
    reconcileSeed: () => Promise.reject(makeRealmError("PODMAN_MACHINE_DOWN")),
  });
  assert.equal(report.reconciled, 0);
  assert.equal(report.reconcileFailed, 2, "both seeded sessions are counted failed");
  assert.deepEqual(report.reconcileFailureCodes, ["PODMAN_MACHINE_DOWN", "PODMAN_MACHINE_DOWN"]);
  assert.deepEqual(
    report.reconcileFailures,
    [`${KEPT} PODMAN_MACHINE_DOWN`, `${ADOPTED} PODMAN_MACHINE_DOWN`],
    "each failed seed is named with its code, in seed order",
  );
});
