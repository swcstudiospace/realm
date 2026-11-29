// disk-quotas doctor item (Phase 62): per-project usage against quota with projected
// exhaustion. The inventory is injected, so no filesystem is touched.

import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { quotaCheck } from "../../src/doctor/quota-check.js";
import { loadRuntimeConfig } from "../../src/runtime/config.js";
import type { StateInventory } from "../../src/quotas/inventory.js";

const DAY = 86_400_000;

function inventory(
  sessions: StateInventory["sessions"],
  totalBytes: number,
): StateInventory {
  return { stateDir: "state", sessions, stacks: {}, totalBytes };
}

function session(
  sessionId: string,
  checkpoints: { readonly id: string; readonly bytes: number; readonly mtimeMs: number }[],
) {
  return {
    sessionId,
    bound: true,
    recordBytes: 100,
    checkpoints: checkpoints.map((checkpoint) => ({ ...checkpoint, complete: true })),
    checkpointBytes: checkpoints.reduce((sum, checkpoint) => sum + checkpoint.bytes, 0),
  };
}

const NOW = 10 * DAY;

void test("disk-quotas passes under every cap with per-project lines", async () => {
  const result = await quotaCheck({
    stateDir: "state",
    nowMs: NOW,
    inventory: () =>
      Promise.resolve(
        inventory(
          [session("pa", [{ id: "c1", bytes: 100, mtimeMs: 0 }, { id: "c2", bytes: 100, mtimeMs: NOW }])],
          1000,
        ),
      ),
  });
  assert.equal(result.id, "disk-quotas");
  assert.equal(result.status, "pass");
  assert.equal(result.fix, null);
  assert.match(result.detail, /pa: 2 checkpoints/);
  assert.match(result.detail, /state total/);
  assert.doesNotMatch(result.detail, /\//);
});

void test("disk-quotas fails past the count cap with the remedy", async () => {
  const result = await quotaCheck({
    stateDir: "state",
    nowMs: NOW,
    inventory: () =>
      Promise.resolve(
        inventory(
          [
            session(
              "pa",
              Array.from({ length: 11 }, (_, index) => ({ id: `c${String(index)}`, bytes: 10, mtimeMs: index * 1000 })),
            ),
          ],
          1000,
        ),
      ),
  });
  assert.equal(result.status, "fail");
  assert.match(result.fix ?? "", /maxCheckpointsPerSession/);
  assert.match(result.fix ?? "", /config\.json/);
  assert.doesNotMatch(result.fix ?? "", /\//);
});

void test("disk-quotas warns near a cap before it refuses", async () => {
  const eightGib = 8 * 1024 * 1024 * 1024;
  const result = await quotaCheck({
    stateDir: "state",
    nowMs: NOW,
    inventory: () =>
      Promise.resolve(
        inventory([session("pa", [{ id: "c1", bytes: eightGib * 0.85, mtimeMs: 0 }])], 1000),
      ),
  });
  assert.equal(result.status, "warn");
  assert.match(result.fix ?? "", /near a quota cap/);
});

void test("disk-quotas warns on a projected exhaustion inside thirty days", async () => {
  const result = await quotaCheck({
    stateDir: "state",
    nowMs: 10 * DAY,
    inventory: () =>
      Promise.resolve(
        inventory(
          [session("pa", [{ id: "c1", bytes: 3 * 1024 * 1024 * 1024, mtimeMs: 0 }, { id: "c2", bytes: 3 * 1024 * 1024 * 1024, mtimeMs: 9 * DAY }])],
          1000,
        ),
      ),
  });
  assert.equal(result.status, "warn");
  assert.match(result.detail, /days at current growth/);
});

void test("disk-quotas fails past the state cap", async () => {
  const result = await quotaCheck({
    stateDir: "state",
    nowMs: NOW,
    inventory: () => Promise.resolve(inventory([], 17 * 1024 * 1024 * 1024)),
  });
  assert.equal(result.status, "fail");
  assert.match(result.fix ?? "", /maxStateBytes/);
});

void test("disk-quotas warns when the inventory cannot be read", async () => {
  const result = await quotaCheck({
    stateDir: "state",
    inventory: () => Promise.reject(new Error("unreadable")),
  });
  assert.equal(result.id, "disk-quotas");
  assert.equal(result.status, "warn");
  assert.match(result.detail, /unavailable/);
});

void test("disk-quotas honors configured keys over the defaults", async () => {
  const stateDir = join(tmpdir(), "realm-quota-state");
  const base = {
    image: `ghcr.io/example/realm-agent@sha256:${"a".repeat(64)}`,
    stateDir,
    workspaceRoot: "/srv/workspace",
    maxCheckpointsPerSession: 1,
  };
  const failing = await quotaCheck({
    stateDir,
    runtimeConfig: loadRuntimeConfig(base),
    nowMs: NOW,
    inventory: () =>
      Promise.resolve(
        inventory(
          [session("pa", [{ id: "c1", bytes: 10, mtimeMs: 0 }, { id: "c2", bytes: 10, mtimeMs: NOW }])],
          1000,
        ),
      ),
  });
  assert.equal(failing.status, "fail");
});
