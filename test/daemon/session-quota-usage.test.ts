// Per-project quota usage for the status reply (Phase 62): the line reports counts,
// bytes, the resolved caps and the projected exhaustion; numbers only, never session
// ids, paths or secrets. Hermetic: real temporary directories, no daemon, no Podman.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionQuotaUsage } from "../../src/daemon/seams.js";
import {
  DEFAULT_MAX_CHECKPOINT_BYTES_PER_SESSION,
  DEFAULT_MAX_CHECKPOINTS_PER_SESSION,
  DEFAULT_MAX_STATE_BYTES,
  type SessionQuotaUsage,
} from "../../src/quotas/quotas.js";

const DAY = 86_400_000;
const T0 = 1_700_000_000_000;
const SESSION = "quota-status-01";

function layout(t: TestContext): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-status-quota-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  return base;
}

function writeBytes(path: string, bytes: number): void {
  writeFileSync(path, Buffer.alloc(bytes, 0x61));
}

function requireUsage(usage: SessionQuotaUsage | undefined): SessionQuotaUsage {
  if (usage === undefined) {
    throw new Error("expected session quota usage, got undefined");
  }
  return usage;
}

function seed(t: TestContext): { readonly stateDir: string; readonly nowMs: number } {
  const base = layout(t);
  const stateDir = join(base, "state");
  mkdirSync(join(stateDir, "sessions"), { recursive: true });
  writeFileSync(join(stateDir, "sessions", `${SESSION}.json`), JSON.stringify({ sessionId: SESSION }));
  const c1 = join(stateDir, "checkpoints", SESSION, "c1");
  mkdirSync(join(c1, "tree"), { recursive: true });
  const manifest1 = join(c1, "manifest.json");
  writeFileSync(manifest1, JSON.stringify({ schema: 1, entries: [] }));
  writeBytes(join(c1, "tree", "file.txt"), 100);
  utimesSync(manifest1, new Date(T0), new Date(T0));
  const c2 = join(stateDir, "checkpoints", SESSION, "c2");
  mkdirSync(join(c2, "tree"), { recursive: true });
  const manifest2 = join(c2, "manifest.json");
  writeFileSync(manifest2, JSON.stringify({ schema: 1, entries: [] }));
  writeBytes(join(c2, "tree", "file.txt"), 300);
  utimesSync(manifest2, new Date(T0 + DAY), new Date(T0 + DAY));
  return { stateDir, nowMs: T0 + 2 * DAY };
}

void test("status usage reports per-project counts, bytes, caps and projected exhaustion", async (t) => {
  const { stateDir, nowMs } = seed(t);
  const usage = requireUsage(await sessionQuotaUsage(stateDir, {}, SESSION, nowMs));
  assert.equal(usage.checkpoints, 2);
  assert.ok(usage.checkpointBytes >= 400, "usage bytes cover both checkpoint trees");
  assert.deepEqual(usage.limits, {
    maxCheckpointsPerSession: DEFAULT_MAX_CHECKPOINTS_PER_SESSION,
    maxCheckpointBytesPerSession: DEFAULT_MAX_CHECKPOINT_BYTES_PER_SESSION,
    maxStateBytes: DEFAULT_MAX_STATE_BYTES,
  });
  const projection = usage.projection;
  if (projection.kind !== "projected") {
    throw new Error(`expected a projected exhaustion, got ${projection.kind}`);
  }
  assert.ok(projection.dailyGrowthBytes > 0);
  assert.ok(projection.daysUntilExhaustion > 365);
});

void test("status usage carries numbers only, never session ids, paths or secrets", async (t) => {
  const { stateDir, nowMs } = seed(t);
  const usage = requireUsage(await sessionQuotaUsage(stateDir, {}, SESSION, nowMs));
  assert.deepEqual(Object.keys(usage).sort(), ["checkpointBytes", "checkpoints", "limits", "projection"]);
  const seen = JSON.stringify(usage);
  assert.equal(seen.includes(SESSION), false);
  assert.equal(seen.includes(stateDir), false);
  assert.equal(seen.includes("secret"), false);
});

void test("status usage reports zeros for a session with no checkpoints", async (t) => {
  const { stateDir, nowMs } = seed(t);
  const usage = requireUsage(await sessionQuotaUsage(stateDir, {}, "no-such-session", nowMs));
  assert.equal(usage.checkpoints, 0);
  assert.equal(usage.checkpointBytes, 0);
  assert.deepEqual(usage.projection, { kind: "insufficient-history" });
});

void test("status usage honors configured caps over the measured defaults", async (t) => {
  const { stateDir, nowMs } = seed(t);
  const usage = requireUsage(await sessionQuotaUsage(stateDir, { maxCheckpointsPerSession: 5 }, SESSION, nowMs));
  assert.equal(usage.limits.maxCheckpointsPerSession, 5);
  assert.equal(usage.limits.maxCheckpointBytesPerSession, DEFAULT_MAX_CHECKPOINT_BYTES_PER_SESSION);
  assert.equal(usage.limits.maxStateBytes, DEFAULT_MAX_STATE_BYTES);
});
