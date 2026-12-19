// The heal seams of a session the daemon holds (Realm 20 E12): the heal loop restarts a session in error through the controller, and
// reports a session that stays in error with the code it settled on, instead of recording a no-op as a repair.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { State } from "../../src/core/states.js";
import type { StateSnapshot } from "../../src/core/state-machine.js";
import { runHeal, type HealFinding, type HealReport } from "../../src/doctor/heal.js";
import { sessionHealSeams } from "../../src/realm/heal-seams.js";

interface Rig {
  readonly stateDir: string;
  readonly controller: { snapshot: () => StateSnapshot; start: () => Promise<StateSnapshot> };
  readonly state: { value: State; reason: string; starts: number; afterStart: { state: State; reason: string } };
}

function rig(t: TestContext, initial: { state: State; reason: string }, afterStart: { state: State; reason: string }): Rig {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-heal-seams-")));
  t.after(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });
  const state: Rig["state"] = { value: initial.state, reason: initial.reason, starts: 0, afterStart };
  const snapshot = (): StateSnapshot => ({ state: state.value, reason: state.reason, lastTransitionAt: "2026-12-19T10:00:00.000Z", contractVersion: "1" });
  return {
    stateDir,
    state,
    controller: {
      snapshot,
      start: () => {
        state.starts += 1;
        state.value = state.afterStart.state;
        state.reason = state.afterStart.reason;
        return Promise.resolve(snapshot());
      },
    },
  };
}

// The attach-refusal finding only: the workspace-binding finding reads a registry the fixture has no reason to build.
async function attachFindings(r: Rig): Promise<readonly HealFinding[]> {
  const seams = sessionHealSeams({ controller: r.controller, stateDir: r.stateDir, workspace: r.stateDir });
  return (await seams.preDiagnose()).filter((finding) => finding.id === "attach-refusal");
}

async function healWith(r: Rig, dryRun: boolean): Promise<HealReport> {
  const seams = sessionHealSeams({ controller: r.controller, stateDir: r.stateDir, workspace: r.stateDir });
  return runHeal({
    stateDir: r.stateDir,
    env: {},
    dryRun,
    runChecks: () => Promise.resolve([]),
    preDiagnose: () => attachFindings(r),
    restartSession: seams.restartSession,
  });
}

void test("a session in error is diagnosed as an attach refusal carrying its catalogue code, and one that is not is not", async (t) => {
  const broken = rig(t, { state: "error", reason: "AGENTOS_CRASH_LOOP" }, { state: "active", reason: "up" });
  assert.deepEqual(await attachFindings(broken), [{ id: "attach-refusal", status: "fail", detail: "AGENTOS_CRASH_LOOP" }]);
  const freeText = rig(t, { state: "error", reason: "probe failed for /secret/path" }, { state: "active", reason: "up" });
  assert.equal((await attachFindings(freeText))[0]?.detail, "session in error", "free text is never carried into a finding");
  const fine = rig(t, { state: "active", reason: "up" }, { state: "active", reason: "up" });
  assert.equal((await attachFindings(fine))[0]?.status, "pass");
});

void test("heal restarts a session in error through the controller and leaves the realm healthy", async (t) => {
  const r = rig(t, { state: "error", reason: "AGENTOS_CRASH_LOOP" }, { state: "active", reason: "up" });
  const report = await healWith(r, false);
  assert.equal(r.state.starts, 1);
  assert.deepEqual(report.actions.map((action) => [action.check, action.action, action.outcome]), [["attach-refusal", "restart-session", "applied"]]);
  assert.equal(report.healthy, true);
  assert.equal(report.remaining.length, 0);
});

void test("a restart that leaves the session in error is a refused repair naming the code it settled on, and stays remaining", async (t) => {
  const r = rig(t, { state: "error", reason: "AGENTOS_CRASH_LOOP" }, { state: "error", reason: "OPENSHELL_START_FAILED" });
  const report = await healWith(r, false);
  assert.equal(r.state.starts, 1, "a refused repair is not retried within the heal");
  assert.deepEqual(report.actions.map((action) => [action.action, action.outcome, action.detail]), [["restart-session", "refused", "OPENSHELL_START_FAILED"]]);
  assert.equal(report.healthy, false);
  assert.deepEqual(report.remaining, ["attach-refusal"]);
});

void test("a dry run plans the restart and starts nothing; a session that is not in error needs none", async (t) => {
  const r = rig(t, { state: "error", reason: "AGENTOS_CRASH_LOOP" }, { state: "active", reason: "up" });
  const planned = await healWith(r, true);
  assert.equal(r.state.starts, 0);
  assert.deepEqual(planned.actions.map((action) => [action.action, action.outcome]), [["restart-session", "would-apply"]]);
  const fine = rig(t, { state: "active", reason: "up" }, { state: "active", reason: "up" });
  const report = await healWith(fine, false);
  assert.equal(fine.state.starts, 0);
  assert.equal(report.actions.length, 0);
  assert.equal(report.healthy, true);
});
