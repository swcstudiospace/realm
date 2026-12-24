// Hermetic pins for the multi-worktree reconciliation stress harness (Phase 66,
// code halves: nightly-CI wiring belongs to Wave B). Observable behaviour only:
// seeded determinism, record reconciliation, refusal completeness, and the
// scaling table shape. No live surface: the state dir is always a tmp dir.

import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { testTimeout } from "../support/timing.js";
import {
  ledgerFileOf,
  reconcileStressArtifacts,
  runReconcileStress,
  scalingTable,
} from "../support/reconcile-stress.js";

function makeStateDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "realm-reconcile-stress-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

void test(
  "seeded runs replay the identical attempt sequence",
  testTimeout(30_000),
  async (t) => {
    const firstDir = makeStateDir(t);
    const secondDir = makeStateDir(t);
    const options = { seed: 20260601, worktrees: 4, transitionsPerWorktree: 12 };
    const first = await runReconcileStress({ stateDir: firstDir, graphId: "g", ...options });
    const second = await runReconcileStress({ stateDir: secondDir, graphId: "g", ...options });
    assert.equal(first.attempts.length, second.attempts.length);
    assert.deepEqual(
      first.attempts.map((a) => [a.nodeId, a.from, a.event, a.applied]),
      second.attempts.map((a) => [a.nodeId, a.from, a.event, a.applied]),
    );
    assert.equal(first.summary.applied, second.summary.applied);
    assert.equal(first.summary.refused, second.summary.refused);
  },
);

void test(
  "reconciliation holds on a mixed legal/illegal run",
  testTimeout(60_000),
  async (t) => {
    const stateDir = makeStateDir(t);
    const { attempts, refusals, summary } = await runReconcileStress({
      stateDir,
      graphId: "mixed",
      seed: 7,
      worktrees: 6,
      transitionsPerWorktree: 15,
      illegalRatio: 0.3,
    });
    assert.ok(summary.applied > 0, "expected some applied transitions");
    assert.ok(summary.refused > 0, "expected some refused transitions");
    assert.equal(refusals.length, summary.refused);
    const { ok, findings } = reconcileStressArtifacts(stateDir, "mixed", attempts, refusals);
    assert.deepEqual(findings, [], `expected no findings, got ${JSON.stringify(findings)}`);
    assert.equal(ok, true);
  },
);

void test(
  "an all-illegal run applies nothing and records every refusal",
  testTimeout(30_000),
  async (t) => {
    const stateDir = makeStateDir(t);
    const { attempts, refusals, summary } = await runReconcileStress({
      stateDir,
      graphId: "all-refused",
      seed: 3,
      worktrees: 3,
      transitionsPerWorktree: 5,
      illegalRatio: 1,
    });
    assert.equal(summary.applied, 0);
    assert.equal(summary.refused, attempts.length);
    const { ok, findings } = reconcileStressArtifacts(stateDir, "all-refused", attempts, refusals);
    assert.deepEqual(findings, [], `expected no findings, got ${JSON.stringify(findings)}`);
    assert.equal(ok, true);
  },
);

void test(
  "the checker reports a duplicated log entry as applied-twice",
  testTimeout(30_000),
  async (t) => {
    const stateDir = makeStateDir(t);
    const { attempts, refusals } = await runReconcileStress({
      stateDir,
      graphId: "dup",
      seed: 11,
      worktrees: 2,
      transitionsPerWorktree: 6,
      illegalRatio: 0,
    });
    assert.ok(attempts.length > 0);
    const logFile = ledgerFileOf(stateDir, "dup");
    const first = readFileSync(logFile, "utf8").split("\n").find((line) => line.includes('"kind":"transition"'));
    assert.ok(first);
    appendFileSync(logFile, `${first}\n`);
    const { ok, findings } = reconcileStressArtifacts(stateDir, "dup", attempts, refusals);
    assert.equal(ok, false);
    assert.ok(
      findings.some((f) => f.check === "no-transition-twice" || f.check === "applied-count"),
      `expected a duplication finding, got ${JSON.stringify(findings)}`,
    );
  },
);

void test(
  "the checker reports a refused attempt with no record as a silent drop",
  testTimeout(30_000),
  async (t) => {
    const stateDir = makeStateDir(t);
    const { attempts, refusals } = await runReconcileStress({
      stateDir,
      graphId: "drop",
      seed: 7,
      worktrees: 4,
      transitionsPerWorktree: 8,
      illegalRatio: 0.5,
    });
    assert.ok(refusals.length > 0, "expected at least one refusal to drop");
    const dropped = refusals.slice(1);
    const { ok, findings } = reconcileStressArtifacts(stateDir, "drop", attempts, dropped);
    assert.equal(ok, false);
    assert.ok(
      findings.some((f) => f.check === "refusal-recorded"),
      `expected a silent-drop finding, got ${JSON.stringify(findings)}`,
    );
  },
);

void test(
  "scaling table reports one reconciled row per N",
  testTimeout(120_000),
  async (t) => {
    const root = makeStateDir(t);
    const rows = await scalingTable(root, "scale", 99, [1, 2, 4], 6);
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map((r) => r.n), [1, 2, 4]);
    for (const row of rows) {
      assert.equal(row.ok, true, `N=${String(row.n)} failed reconciliation`);
      assert.ok(row.elapsedMs >= 0);
      assert.ok(row.avgMsPerTransition >= 0);
      assert.equal(row.applied + row.refused, row.n * 6);
    }
  },
);
