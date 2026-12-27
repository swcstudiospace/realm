// Snapshot quota gate (Phase 62): past a cap the gate refuses with POLICY_DENIED while
// the same input carries operator advice through checkQuotaFit; eviction is
// hold-protected (never under an active sandbox, never the only or newest checkpoint,
// never a partial) and stops as soon as the caps fit. A probe that throws reads as
// active, so an unproven sandbox never loses a checkpoint. Hermetic: fake seams only,
// no filesystem, no daemon.

import { test } from "node:test";
import assert from "node:assert/strict";
import { RealmError } from "../../src/core/errors.js";
import type { CheckpointRecord } from "../../src/quotas/inventory.js";
import {
  checkQuotaFit,
  resolveQuotaLimits,
  type QuotaBreach,
  type QuotaLimits,
} from "../../src/quotas/quotas.js";
import { enforceSnapshotQuota, type SnapshotQuotaSeams } from "../../src/quotas/snapshot-gate.js";

function record(id: string, bytes: number, mtimeMs: number, complete = true): CheckpointRecord {
  return { id, bytes, mtimeMs, complete };
}

function limits(): QuotaLimits {
  return resolveQuotaLimits({
    maxCheckpointsPerSession: 2,
    maxCheckpointBytesPerSession: 250,
    maxStateBytes: 100_000,
  });
}

function seamsOf(
  script: {
    readonly records: readonly CheckpointRecord[];
    readonly stateBytes: number;
    readonly active: boolean | "throw";
  },
  evicted: string[],
): SnapshotQuotaSeams {
  return {
    listRecords: () => Promise.resolve(script.records),
    readStateBytes: () => Promise.resolve(script.stateBytes),
    probeActive: () => {
      if (script.active === "throw") {
        return Promise.reject(new Error("probe failed"));
      }
      return Promise.resolve(script.active);
    },
    evict: (id: string) => {
      evicted.push(id);
      return Promise.resolve();
    },
    lineageHeld: () => new Set<string>(),
  };
}

function requireBreach(breach: QuotaBreach | undefined): QuotaBreach {
  if (breach === undefined) {
    throw new Error("expected a quota breach, got undefined");
  }
  return breach;
}

async function rejectsDenied(promise: Promise<void>): Promise<void> {
  await assert.rejects(
    promise,
    (error: unknown) => error instanceof RealmError && error.code === "POLICY_DENIED",
  );
}

void test("inside every cap the gate resolves without evicting", async () => {
  const evicted: string[] = [];
  await enforceSnapshotQuota("p1", 10, limits(), seamsOf({
    records: [record("c1", 100, 1000)],
    stateBytes: 100,
    active: false,
  }, evicted));
  assert.deepEqual(evicted, []);
});

void test("past the count cap the gate evicts oldest-first and keeps the newest", async () => {
  const evicted: string[] = [];
  await enforceSnapshotQuota("p1", 10, limits(), seamsOf({
    records: [record("c1", 100, 1000), record("c2", 100, 2000), record("c3", 100, 3000)],
    stateBytes: 100,
    active: false,
  }, evicted));
  assert.deepEqual(evicted, ["c1", "c2"]);
});

void test("eviction stops as soon as the caps fit, keeping the rest", async () => {
  const evicted: string[] = [];
  await enforceSnapshotQuota("p1", 10, limits(), seamsOf({
    records: [record("c1", 200, 1000), record("c2", 50, 2000)],
    stateBytes: 100,
    active: false,
  }, evicted));
  assert.deepEqual(evicted, ["c1"]);
});

void test("under an active sandbox the gate refuses without evicting", async () => {
  const evicted: string[] = [];
  await rejectsDenied(enforceSnapshotQuota("p1", 10, limits(), seamsOf({
    records: [record("c1", 100, 1000), record("c2", 100, 2000)],
    stateBytes: 100,
    active: true,
  }, evicted)));
  assert.deepEqual(evicted, []);
});

void test("a probe that throws reads as active: refuse without evicting", async () => {
  const evicted: string[] = [];
  await rejectsDenied(enforceSnapshotQuota("p1", 10, limits(), seamsOf({
    records: [record("c1", 100, 1000), record("c2", 100, 2000)],
    stateBytes: 100,
    active: "throw",
  }, evicted)));
  assert.deepEqual(evicted, []);
});

void test("the only checkpoint is never evicted: refuse without evicting", async () => {
  const evicted: string[] = [];
  const quota = resolveQuotaLimits({ maxCheckpointsPerSession: 1 });
  await rejectsDenied(enforceSnapshotQuota("p1", 10, quota, seamsOf({
    records: [record("c1", 100, 1000)],
    stateBytes: 100,
    active: false,
  }, evicted)));
  assert.deepEqual(evicted, []);
});

void test("partials are never evicted: the newest stays, the oldest goes", async () => {
  const evicted: string[] = [];
  const quota = resolveQuotaLimits({
    maxCheckpointsPerSession: 10,
    maxCheckpointBytesPerSession: 150,
    maxStateBytes: 1_000_000_000,
  });
  await enforceSnapshotQuota("p1", 10, quota, seamsOf({
    records: [record("c1", 100, 1000), record("c2", 100, 2000), record("p", 1000, 500, false)],
    stateBytes: 100,
    active: false,
  }, evicted));
  assert.deepEqual(evicted, ["c1"]);
});

void test("a state-bytes breach refuses: eviction cannot free the whole state", async () => {
  const evicted: string[] = [];
  const quota = resolveQuotaLimits({
    maxCheckpointsPerSession: 10,
    maxCheckpointBytesPerSession: 1_000_000_000,
    maxStateBytes: 50,
  });
  await rejectsDenied(enforceSnapshotQuota("p1", 10, quota, seamsOf({
    records: [record("c1", 100, 1000), record("c2", 100, 2000)],
    stateBytes: 300,
    active: false,
  }, evicted)));
  assert.ok(!evicted.includes("c2"), "the newest checkpoint is never evicted");
});

void test("the state cap counts the snapshot about to be taken", async () => {
  const quota = resolveQuotaLimits({ maxStateBytes: 100 });
  await assert.rejects(
    enforceSnapshotQuota("p1", 50, quota, seamsOf({ records: [], stateBytes: 90, active: false }, [])),
    (error: unknown) =>
      error instanceof RealmError && error.code === "POLICY_DENIED" &&
      (error as RealmError & { quota: QuotaBreach }).quota.scope === "state-bytes",
  );
});

void test("the state cap counts the bytes the planned evictions free", async () => {
  const evicted: string[] = [];
  const quota = resolveQuotaLimits({ maxStateBytes: 100 });
  // State 110 minus the evicted c1 (50) plus the snapshot (10) is 70.
  await enforceSnapshotQuota("p1", 10, quota, seamsOf({
    records: [record("c1", 50, 1000), record("c2", 10, 2000)],
    stateBytes: 110,
    active: false,
  }, evicted));
  assert.deepEqual(evicted, ["c1"]);
});

void test("the same over-cap input carries operator advice naming the key", () => {
  const breach = requireBreach(
    checkQuotaFit({
      sessionId: "p1",
      checkpointCount: 3,
      checkpointBytes: 10,
      stateBytes: 10,
      limits: limits(),
    }),
  );
  assert.equal(breach.scope, "checkpoints-per-session");
  assert.match(breach.advice, /maxCheckpointsPerSession/);
  assert.match(breach.advice, /config\.json/);
});

void test("a lineage-held create that leaves no evictable room under maxStateBytes is refused on the state cap", async () => {
  const quota = resolveQuotaLimits({
    maxCheckpointsPerSession: 100,
    maxCheckpointBytesPerSession: 100_000,
    maxStateBytes: 1_000,
  });
  const held = new Set(["b1", "b2"]);
  const records = [record("b1", 300, 1000), record("b2", 300, 2000), record("c3", 100, 3000)];
  const evicted: string[] = [];
  // Held 600 plus other state 200 plus the create and two reserve slots of 100 = 1100 > 1000.
  await assert.rejects(
    enforceSnapshotQuota("p1", 100, quota, { ...seamsOf({ records, stateBytes: 900, active: false }, evicted), lineageHeld: () => held }, { heldByLineage: true }),
    (error: unknown) =>
      error instanceof RealmError && error.code === "POLICY_DENIED" &&
      (error as RealmError & { quota: QuotaBreach }).quota.scope === "state-bytes",
  );
  assert.deepEqual(evicted, []);
  // The evictable c3 is not counted against the reserve: at stateBytes 700 it fits (700 - 100 + 300 = 900).
  await enforceSnapshotQuota("p1", 100, quota, { ...seamsOf({ records, stateBytes: 700, active: false }, evicted), lineageHeld: () => held }, { heldByLineage: true });
  assert.deepEqual(evicted, []);
});
