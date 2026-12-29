// Podman-gated live reconciliation run (Phase 66, code halves: nightly-CI
// wiring belongs to Wave B). Without REALM_LIVE_RECONCILE=1 and Podman the
// file skips, naming the first missing prerequisite. When gated in, it runs
// the driver at a larger N and writes a SUMMARY receipt stating the largest N
// verified.
//
// Gate. The file skips, naming the first missing prerequisite, unless
// REALM_LIVE_RECONCILE=1 and `podman --version` succeeds (PODMAN_MISSING).
// The run creates only its own tmp state dir and removes it afterwards; no
// container is started and no shared state is touched.
//
// Posture. Fail-closed throughout; no policy change, no host secret.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { testTimeout } from "../support/timing.js";
import {
  LIVE_RECONCILE_VARIABLE,
  liveReconcileSkipReason,
  reconcileStressArtifacts,
  runReconcileStress,
  scalingTable,
} from "../support/reconcile-stress.js";

const LIVE_N = 1024;
const LIVE_TRANSITIONS = 20;
const LIVE_SEED = 20260601;

const gate = await liveReconcileSkipReason(process.env);

void test(
  "live reconciliation across N worktrees with a SUMMARY receipt",
  { skip: gate, ...testTimeout(300_000) },
  async (t) => {
    const stateDir = mkdtempSync(join(tmpdir(), "realm-reconcile-live-"));
    t.after(() => {
      rmSync(stateDir, { recursive: true, force: true });
    });
    const graphId = "live";
    const { attempts, refusals, summary } = await runReconcileStress({
      stateDir,
      graphId,
      seed: LIVE_SEED,
      worktrees: LIVE_N,
      transitionsPerWorktree: LIVE_TRANSITIONS,
      illegalRatio: 0.25,
    });
    const { ok, findings } = reconcileStressArtifacts(stateDir, graphId, attempts, refusals);
    assert.deepEqual(findings, [], `reconciliation failed: ${JSON.stringify(findings)}`);
    assert.equal(ok, true);
    const rows = await scalingTable(join(stateDir, "scaling"), "live-scale", LIVE_SEED, [1, 4, 8, LIVE_N], 8);
    const largestVerifiedN = rows.every((r) => r.ok) ? LIVE_N : 0;
    const receipt = {
      gate: LIVE_RECONCILE_VARIABLE,
      seed: LIVE_SEED,
      attempted: summary.attempted,
      applied: summary.applied,
      refused: summary.refused,
      elapsedMs: summary.elapsedMs,
      avgMsPerTransition: summary.avgMsPerTransition,
      scaling: rows.map((r) => ({
        n: r.n,
        elapsedMs: r.elapsedMs,
        avgMsPerTransition: r.avgMsPerTransition,
        ok: r.ok,
      })),
      largestVerifiedN,
    };
    writeFileSync(join(stateDir, "SUMMARY.json"), `${JSON.stringify(receipt, null, 2)}\n`);
    assert.equal(largestVerifiedN, LIVE_N);
  },
);
