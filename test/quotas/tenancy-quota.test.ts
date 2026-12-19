// Per-tenancy quotas (Phase 79, U3): the fit scopes to the tenant's sessions through a
// caller-supplied tenancy map, a runaway tenant is capped (eviction under the snapshot-gate
// holds) without starving the sibling tenant, an exhaustion refusal carries the quota payload
// in the U2 envelope shape on the thrown RealmError, and unscoped callers observe the exact
// Phase 62 behavior. Hermetic: fake seams only, no filesystem, no daemon.

import { test } from "node:test";
import assert from "node:assert/strict";
import { RealmError } from "../../src/core/errors.js";
import {
  groupInventoryByTenant,
  type CheckpointRecord,
  type StateInventory,
} from "../../src/quotas/inventory.js";
import {
  checkQuotaFit,
  quotaRefusalFromBreach,
  resolveQuotaLimits,
  type QuotaBreach,
  type TenantSessionUsage,
} from "../../src/quotas/quotas.js";
import {
  enforceSnapshotQuota,
  QuotaRefusalError,
  type SnapshotQuotaSeams,
  type TenantSessionRecords,
} from "../../src/quotas/snapshot-gate.js";

function record(id: string, bytes: number, mtimeMs: number, complete = true): CheckpointRecord {
  return { id, bytes, mtimeMs, complete };
}

function requireBreach(breach: QuotaBreach | undefined): QuotaBreach {
  if (breach === undefined) {
    throw new Error("expected a quota breach, got undefined");
  }
  return breach;
}

const TENANT_OF = new Map<string, string>([
  ["s1", "lane-a"],
  ["s2", "lane-a"],
  ["s3", "gsd-b"],
]);

const TENANT_SESSIONS: readonly TenantSessionUsage[] = [
  { sessionId: "s1", checkpointCount: 2, checkpointBytes: 200 },
  { sessionId: "s2", checkpointCount: 2, checkpointBytes: 200 },
  { sessionId: "s3", checkpointCount: 1, checkpointBytes: 50 },
];

void test("unscoped checkQuotaFit advice is byte-identical to the Phase 62 text", () => {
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
  assert.equal(
    breach.advice,
    "session p1 holds 11 checkpoints against maxCheckpointsPerSession 10: " +
      "remove the oldest checkpoint directories of this session or raise " +
      "maxCheckpointsPerSession in config.json",
  );
});

void test("tenant-scoped fit sums the tenant's sessions and leaves the sibling alone", () => {
  const limits = resolveQuotaLimits({ maxCheckpointsPerSession: 3 });
  const runaway = requireBreach(
    checkQuotaFit({
      sessionId: "s1",
      checkpointCount: 3,
      checkpointBytes: 210,
      stateBytes: 100,
      limits,
      tenant: "lane-a",
      tenantSessions: TENANT_SESSIONS,
      sessionTenant: TENANT_OF,
    }),
  );
  assert.equal(runaway.scope, "checkpoints-per-session");
  assert.equal(runaway.limit, 3);
  assert.equal(runaway.used, 4);
  assert.match(runaway.advice, /tenant lane-a holds 4 checkpoints/);
  const sibling = checkQuotaFit({
    sessionId: "s3",
    checkpointCount: 2,
    checkpointBytes: 60,
    stateBytes: 100,
    limits,
    tenant: "gsd-b",
    tenantSessions: TENANT_SESSIONS,
    sessionTenant: TENANT_OF,
  });
  assert.equal(sibling, undefined);
});

void test("tenant-scoped byte fit sums the tenant's checkpoint bytes", () => {
  const breach = requireBreach(
    checkQuotaFit({
      sessionId: "s1",
      checkpointCount: 1,
      checkpointBytes: 60,
      stateBytes: 100,
      limits: resolveQuotaLimits({
        maxCheckpointsPerSession: 10,
        maxCheckpointBytesPerSession: 300,
        maxStateBytes: 100_000,
      }),
      tenant: "lane-a",
      tenantSessions: TENANT_SESSIONS,
      sessionTenant: TENANT_OF,
    }),
  );
  assert.equal(breach.scope, "checkpoint-bytes-per-session");
  assert.equal(breach.used, 400);
  assert.match(breach.advice, /tenant lane-a checkpoints use 400\.0 B/);
});

void test("quotaRefusalFromBreach carries the payload in the U2 envelope shape", () => {
  const breach: QuotaBreach = {
    scope: "checkpoint-bytes-per-session",
    limit: 300,
    used: 400,
    advice: "tenant lane-a checkpoints use 400.0 B: remove old checkpoints",
  };
  const envelope = quotaRefusalFromBreach(breach);
  assert.deepEqual(JSON.parse(JSON.stringify(envelope)) as unknown, {
    state: "quota-exhausted",
    reason: "checkpoint-bytes-per-session",
    retryable: false,
    message: breach.advice,
    scope: "checkpoint-bytes-per-session",
    limit: 300,
    used: 400,
    advice: breach.advice,
  });
});

function tenantSeams(
  creating: readonly CheckpointRecord[],
  tenantSessions: readonly TenantSessionRecords[],
  evicted: string[],
): SnapshotQuotaSeams {
  return {
    listRecords: () => Promise.resolve(creating),
    readStateBytes: () => Promise.resolve(100),
    probeActive: () => Promise.resolve(false),
    evict: (id: string) => {
      evicted.push(id);
      return Promise.resolve();
    },
    lineageHeld: () => new Set<string>(),
    tenantOf: TENANT_OF,
    listTenantSessions: () => Promise.resolve(tenantSessions),
  };
}

void test("the gate caps a runaway tenant by evicting the creating session's oldest", async () => {
  const evicted: string[] = [];
  const quota = resolveQuotaLimits({
    maxCheckpointsPerSession: 3,
    maxCheckpointBytesPerSession: 1_000_000_000,
    maxStateBytes: 1_000_000_000,
  });
  const creating = [record("c1", 100, 1000), record("c2", 100, 2000)];
  const sessions: TenantSessionRecords[] = [
    { sessionId: "s1", records: creating },
    { sessionId: "s2", records: [record("x1", 100, 500)] },
  ];
  await enforceSnapshotQuota("s1", 10, quota, tenantSeams(creating, sessions, evicted), {
    tenant: "lane-a",
  });
  assert.deepEqual(evicted, ["c1"]);
});

void test("a sibling tenant with headroom is unaffected by the runaway", async () => {
  const evicted: string[] = [];
  const quota = resolveQuotaLimits({
    maxCheckpointsPerSession: 3,
    maxCheckpointBytesPerSession: 1_000_000_000,
    maxStateBytes: 1_000_000_000,
  });
  const creating = [record("d1", 100, 1000)];
  const sessions: TenantSessionRecords[] = [{ sessionId: "s3", records: creating }];
  await enforceSnapshotQuota("s3", 10, quota, tenantSeams(creating, sessions, evicted), {
    tenant: "gsd-b",
  });
  assert.deepEqual(evicted, []);
});

void test("an exhaustion refusal carries scope/limit/used/advice in the envelope", async () => {
  const evicted: string[] = [];
  const quota = resolveQuotaLimits({
    maxCheckpointsPerSession: 1,
    maxCheckpointBytesPerSession: 1_000_000_000,
    maxStateBytes: 1_000_000_000,
  });
  const creating = [record("c1", 100, 1000)];
  const sessions: TenantSessionRecords[] = [
    { sessionId: "s1", records: creating },
    { sessionId: "s2", records: [record("x1", 100, 500)] },
  ];
  await assert.rejects(
    enforceSnapshotQuota("s1", 10, quota, tenantSeams(creating, sessions, evicted), {
      tenant: "lane-a",
    }),
    (error: unknown) => {
      assert.ok(error instanceof RealmError);
      assert.equal(error.code, "POLICY_DENIED");
      assert.ok(error instanceof QuotaRefusalError);
      assert.equal(error.quota.scope, "checkpoints-per-session");
      assert.equal(error.quota.limit, 1);
      assert.equal(error.quota.used, 3);
      assert.match(error.quota.advice, /tenant lane-a holds 3 checkpoints/);
      assert.equal(error.refusal.state, "quota-exhausted");
      assert.equal(error.refusal.reason, "checkpoints-per-session");
      assert.equal(error.refusal.retryable, false);
      assert.equal(error.refusal.message, error.quota.advice);
      assert.equal(error.refusal.scope, error.quota.scope);
      assert.equal(error.refusal.limit, error.quota.limit);
      assert.equal(error.refusal.used, error.quota.used);
      assert.equal(error.refusal.advice, error.quota.advice);
      return true;
    },
  );
  assert.deepEqual(evicted, []);
});

void test("an unscoped gate call never consults the tenant seams", async () => {
  const evicted: string[] = [];
  const quota = resolveQuotaLimits({
    maxCheckpointsPerSession: 2,
    maxCheckpointBytesPerSession: 250,
    maxStateBytes: 100_000,
  });
  let consulted = false;
  const seams: SnapshotQuotaSeams = {
    listRecords: () => Promise.resolve([record("c1", 100, 1000), record("c2", 100, 2000)]),
    readStateBytes: () => Promise.resolve(100),
    probeActive: () => Promise.resolve(false),
    evict: (id: string) => {
      evicted.push(id);
      return Promise.resolve();
    },
    lineageHeld: () => new Set<string>(),
    tenantOf: TENANT_OF,
    listTenantSessions: () => {
      consulted = true;
      return Promise.resolve([]);
    },
  };
  await enforceSnapshotQuota("p1", 10, quota, seams);
  assert.equal(consulted, false);
  assert.deepEqual(evicted, ["c1"]);
});

void test("groupInventoryByTenant groups committed usage and skips unmapped sessions", () => {
  const inventory: StateInventory = {
    stateDir: "/state",
    sessions: [
      {
        sessionId: "s1",
        bound: true,
        recordBytes: 10,
        checkpoints: [record("c1", 100, 1000), record("p1", 999, 500, false)],
        checkpointBytes: 1099,
      },
      {
        sessionId: "s2",
        bound: true,
        recordBytes: 10,
        checkpoints: [record("x1", 50, 400)],
        checkpointBytes: 50,
      },
      {
        sessionId: "s3",
        bound: false,
        recordBytes: 0,
        checkpoints: [record("d1", 70, 300)],
        checkpointBytes: 70,
      },
      {
        sessionId: "orphan",
        bound: false,
        recordBytes: 0,
        checkpoints: [record("o1", 5, 100)],
        checkpointBytes: 5,
      },
    ],
    stacks: {},
    totalBytes: 2000,
  };
  assert.deepEqual(groupInventoryByTenant(inventory, TENANT_OF), [
    { tenant: "gsd-b", sessionIds: ["s3"], checkpointCount: 1, checkpointBytes: 70 },
    { tenant: "lane-a", sessionIds: ["s1", "s2"], checkpointCount: 2, checkpointBytes: 150 },
  ]);
});
