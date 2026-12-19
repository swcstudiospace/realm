// Quota pure logic (Phase 62): defaults, fit decisions, hold-protected eviction selection,
// projected exhaustion, byte rendering. No filesystem, no clock, no environment.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkQuotaFit,
  DEFAULT_MAX_CHECKPOINT_BYTES_PER_SESSION,
  DEFAULT_MAX_CHECKPOINTS_PER_SESSION,
  DEFAULT_MAX_STATE_BYTES,
  formatBytes,
  projectCheckpointExhaustion,
  resolveQuotaLimits,
  selectEvictionCandidates,
  type CheckpointDescriptor,
  type EvictionPlan,
  type ExhaustionProjection,
  type HeldCheckpoint,
  type QuotaBreach,
} from "../../src/quotas/quotas.js";

// The flagged `?.`/`??` chains encode real behavior (a missing breach must fail the
// test, not throw a TypeError), so they restructure into throwing helpers: the test
// still fails when the expectation is unmet, and the field reads stay direct.
function requireBreach(breach: QuotaBreach | undefined): QuotaBreach {
  if (breach === undefined) {
    throw new Error("expected checkQuotaFit to refuse past the cap");
  }
  return breach;
}

function heldAt(plan: EvictionPlan, index: number): HeldCheckpoint {
  const held = plan.held[index];
  if (held === undefined) {
    throw new Error(`expected a held checkpoint at index ${String(index)}`);
  }
  return held;
}

function requireProjected(
  projection: ExhaustionProjection,
): Extract<ExhaustionProjection, { readonly kind: "projected" }> {
  if (projection.kind !== "projected") {
    throw new Error(`expected projected exhaustion, got ${projection.kind}`);
  }
  return projection;
}

const GIB = 1024 * 1024 * 1024;

function descriptor(id: string, bytes: number, mtimeMs: number): CheckpointDescriptor {
  return { id, bytes, mtimeMs };
}

void test("defaults are the measured live values (Phase 62 provenance in quotas.ts)", () => {
  assert.equal(DEFAULT_MAX_CHECKPOINTS_PER_SESSION, 10);
  assert.equal(DEFAULT_MAX_CHECKPOINT_BYTES_PER_SESSION, 8 * GIB);
  assert.equal(DEFAULT_MAX_STATE_BYTES, 16 * GIB);
});

void test("resolveQuotaLimits fills absent keys with the measured defaults", () => {
  assert.deepEqual(resolveQuotaLimits({}), {
    maxCheckpointsPerSession: 10,
    maxCheckpointBytesPerSession: 8 * GIB,
    maxStateBytes: 16 * GIB,
  });
  assert.deepEqual(
    resolveQuotaLimits({ maxCheckpointsPerSession: 2, maxCheckpointBytesPerSession: 100, maxStateBytes: 200 }),
    { maxCheckpointsPerSession: 2, maxCheckpointBytesPerSession: 100, maxStateBytes: 200 },
  );
});

void test("checkQuotaFit passes inside every cap", () => {
  const breach = checkQuotaFit({
    sessionId: "p1",
    checkpointCount: 3,
    checkpointBytes: 100,
    stateBytes: 200,
    limits: resolveQuotaLimits({}),
  });
  assert.equal(breach, undefined);
});

void test("checkQuotaFit refuses past the count cap with the key and the remedy", () => {
  const breach = requireBreach(
    checkQuotaFit({
      sessionId: "p1",
      checkpointCount: 11,
      checkpointBytes: 100,
      stateBytes: 200,
      limits: resolveQuotaLimits({}),
    }),
  );
  assert.equal(breach.scope, "checkpoints-per-session");
  assert.equal(breach.limit, 10);
  assert.equal(breach.used, 11);
  assert.match(breach.advice, /maxCheckpointsPerSession/);
  assert.match(breach.advice, /config\.json/);
});

void test("checkQuotaFit refuses past the byte cap with the key and the remedy", () => {
  const breach = requireBreach(
    checkQuotaFit({
      sessionId: "p1",
      checkpointCount: 1,
      checkpointBytes: 8 * GIB + 1,
      stateBytes: 200,
      limits: resolveQuotaLimits({}),
    }),
  );
  assert.equal(breach.scope, "checkpoint-bytes-per-session");
  assert.match(breach.advice, /maxCheckpointBytesPerSession/);
});

void test("checkQuotaFit refuses past the state cap with the key and the remedy", () => {
  const breach = requireBreach(
    checkQuotaFit({
      sessionId: "p1",
      checkpointCount: 1,
      checkpointBytes: 100,
      stateBytes: 16 * GIB + 1,
      limits: resolveQuotaLimits({}),
    }),
  );
  assert.equal(breach.scope, "state-bytes");
  assert.match(breach.advice, /maxStateBytes/);
});

void test("selectEvictionCandidates holds everything under an active session", () => {
  const plan = selectEvictionCandidates(
    [
      { ...descriptor("c1", 10, 1000), complete: true },
      { ...descriptor("c2", 10, 2000), complete: true },
    ],
    true,
  );
  assert.deepEqual(plan.evict, []);
  assert.deepEqual(
    plan.held.map((held) => held.hold),
    ["active-session", "active-session"],
  );
});

void test("selectEvictionCandidates never evicts the only checkpoint", () => {
  const only = { ...descriptor("c1", 10, 1000), complete: true };
  const plan = selectEvictionCandidates([only], false);
  assert.deepEqual(plan.evict, []);
  assert.equal(plan.held.length, 1);
  assert.equal(heldAt(plan, 0).hold, "only-checkpoint");
});

void test("selectEvictionCandidates never evicts the most recent and evicts oldest-first", () => {
  const plan = selectEvictionCandidates(
    [
      { ...descriptor("c3", 10, 3000), complete: true },
      { ...descriptor("c1", 10, 1000), complete: true },
      { ...descriptor("c2", 10, 2000), complete: true },
    ],
    false,
  );
  assert.deepEqual(
    plan.evict.map((entry) => entry.id),
    ["c1", "c2"],
  );
  assert.equal(plan.held.length, 1);
  assert.equal(heldAt(plan, 0).checkpoint.id, "c3");
  assert.equal(heldAt(plan, 0).hold, "most-recent");
});

void test("selectEvictionCandidates never evicts a lineage-held checkpoint", () => {
  const plan = selectEvictionCandidates(
    [
      { ...descriptor("c1", 10, 1000), complete: true },
      { ...descriptor("c2", 10, 2000), complete: true },
      { ...descriptor("c3", 10, 3000), complete: true },
    ],
    false,
    new Set(["c1"]),
  );
  assert.deepEqual(
    plan.evict.map((entry) => entry.id),
    ["c2"],
  );
  assert.deepEqual(
    plan.held.map((held) => `${held.checkpoint.id}:${held.hold}`),
    ["c3:most-recent", "c1:lineage"],
  );
});

void test("selectEvictionCandidates never evicts a partial", () => {
  const plan = selectEvictionCandidates(
    [
      { ...descriptor("c1", 10, 1000), complete: true },
      { ...descriptor("c2", 10, 2000), complete: true },
      { ...descriptor("partial", 5, 500), complete: false },
    ],
    false,
  );
  assert.deepEqual(
    plan.evict.map((entry) => entry.id),
    ["c1"],
  );
  assert.deepEqual(
    plan.held.map((held) => `${held.checkpoint.id}:${held.hold}`),
    ["c2:most-recent", "partial:partial"],
  );
});

void test("projectCheckpointExhaustion reports insufficient history under two checkpoints", () => {
  assert.deepEqual(projectCheckpointExhaustion([], 1000, 9999), { kind: "insufficient-history" });
  assert.deepEqual(projectCheckpointExhaustion([descriptor("c1", 500, 1000)], 1000, 9999), {
    kind: "insufficient-history",
  });
});

void test("projectCheckpointExhaustion projects days from the oldest-to-newest growth rate", () => {
  const day = 86_400_000;
  const projection = requireProjected(
    projectCheckpointExhaustion([descriptor("c1", 100, 0), descriptor("c2", 100, day)], 1000, day),
  );
  assert.equal(projection.daysUntilExhaustion, 4);
  assert.equal(projection.dailyGrowthBytes, 200);
});

void test("projectCheckpointExhaustion reports zero days once the cap is reached", () => {
  const day = 86_400_000;
  const projection = requireProjected(
    projectCheckpointExhaustion([descriptor("c1", 600, 0), descriptor("c2", 600, day)], 1000, day),
  );
  assert.equal(projection.daysUntilExhaustion, 0);
});

void test("projectCheckpointExhaustion reports insufficient history with no time span", () => {
  assert.deepEqual(projectCheckpointExhaustion([descriptor("c1", 100, 5000), descriptor("c2", 100, 5000)], 1000, 5000), {
    kind: "insufficient-history",
  });
});

void test("formatBytes renders fixed units without paths or secrets", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512.0 B");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(8 * GIB), "8.0 GB");
});
