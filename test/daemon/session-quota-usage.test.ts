// Per-project quota usage for the status reply (Phase 62): the line reports counts,
// bytes, the resolved caps and the projected exhaustion; numbers only, never session
// ids, paths or secrets. Hermetic: real temporary directories, no daemon, no Podman.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionQuotaUsage } from "../../src/daemon/seams.js";
import type { DirEntry, FileStat, FsSeams } from "../../src/quotas/inventory.js";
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

// Single-flight fixture: a counting in-memory FsSeams over two checkpoints (c1: a 100 byte tree
// file plus a 20 byte manifest; c2: 300 plus 20), so one raw walk reads the session directory
// exactly twice (listCheckpointRecords and duBytes) and reports 440 checkpoint bytes. The stateDir
// is purely logical (the fake seams never touch the disk) and unique per test, which isolates the
// module-level walk cache. When gated, session-directory reads wait until releaseGate is called.
interface CountingSeams {
  readonly seams: FsSeams;
  readonly sessionDirReads: () => number;
  readonly setStatFailure: (fail: boolean) => void;
  readonly releaseGate: () => void;
}

function countingSeams(stateDir: string, gated: boolean): CountingSeams {
  const sessionDir = join(stateDir, "checkpoints", SESSION);
  const c1 = join(sessionDir, "c1");
  const c2 = join(sessionDir, "c2");
  const dirs = new Map<string, readonly DirEntry[]>([
    [
      sessionDir,
      [
        { name: "c1", isDirectory: true },
        { name: "c2", isDirectory: true },
      ],
    ],
    [
      c1,
      [
        { name: "manifest.json", isDirectory: false },
        { name: "tree", isDirectory: true },
      ],
    ],
    [join(c1, "tree"), [{ name: "file.txt", isDirectory: false }]],
    [
      c2,
      [
        { name: "manifest.json", isDirectory: false },
        { name: "tree", isDirectory: true },
      ],
    ],
    [join(c2, "tree"), [{ name: "file.txt", isDirectory: false }]],
  ]);
  const files = new Map<string, FileStat>([
    [join(c1, "manifest.json"), { bytes: 20, mtimeMs: T0 }],
    [join(c1, "tree", "file.txt"), { bytes: 100, mtimeMs: T0 }],
    [c1, { bytes: 0, mtimeMs: T0 }],
    [join(c2, "manifest.json"), { bytes: 20, mtimeMs: T0 + DAY }],
    [join(c2, "tree", "file.txt"), { bytes: 300, mtimeMs: T0 + DAY }],
    [c2, { bytes: 0, mtimeMs: T0 + DAY }],
  ]);
  let sessionReads = 0;
  let statFails = false;
  let releaseGate: () => void = () => undefined;
  const gate = gated
    ? new Promise<void>((resolve) => {
        releaseGate = () => {
          resolve();
        };
      })
    : Promise.resolve();
  const seams: FsSeams = {
    readdir: async (dir) => {
      if (dir === sessionDir) {
        sessionReads += 1;
        await gate;
      }
      const entries = dirs.get(dir);
      if (entries === undefined) {
        throw new Error(`no such directory: ${dir}`);
      }
      return entries;
    },
    stat: (path) => {
      if (statFails) {
        return Promise.reject(new Error("fake stat failure"));
      }
      return Promise.resolve(files.get(path));
    },
    removeDir: () => Promise.resolve(),
  };
  return {
    seams,
    sessionDirReads: () => sessionReads,
    setStatFailure: (fail) => {
      statFails = fail;
    },
    releaseGate: () => {
      releaseGate();
    },
  };
}

void test("concurrent quota usage calls share a single walk", async () => {
  const stateDir = "/fake/quota-single-flight";
  const fake = countingSeams(stateDir, true);
  const nowMs = T0 + 2 * DAY;
  const first = sessionQuotaUsage(stateDir, {}, SESSION, nowMs, fake.seams);
  const second = sessionQuotaUsage(stateDir, {}, SESSION, nowMs, fake.seams);
  assert.equal(fake.sessionDirReads(), 2, "one walk reads the session directory twice");
  fake.releaseGate();
  const [usage1, usage2] = await Promise.all([first, second]);
  assert.equal(requireUsage(usage1).checkpointBytes, 440);
  assert.equal(requireUsage(usage2).checkpointBytes, 440);
  assert.equal(fake.sessionDirReads(), 2, "the concurrent call did not start a second walk");
});

void test("quota usage within the cooldown reuses the completed walk", async () => {
  const stateDir = "/fake/quota-cooldown-reuse";
  const fake = countingSeams(stateDir, false);
  const nowMs = T0 + 2 * DAY;
  const first = requireUsage(await sessionQuotaUsage(stateDir, {}, SESSION, nowMs, fake.seams));
  assert.equal(fake.sessionDirReads(), 2);
  const second = requireUsage(
    await sessionQuotaUsage(stateDir, {}, SESSION, nowMs + 30_000, fake.seams),
  );
  assert.equal(fake.sessionDirReads(), 2, "no new walk inside the cooldown");
  assert.equal(second.checkpointBytes, first.checkpointBytes);
  assert.equal(second.checkpoints, 2);
});

void test("quota usage at the cooldown boundary starts a fresh walk", async () => {
  const stateDir = "/fake/quota-cooldown-expiry";
  const fake = countingSeams(stateDir, false);
  const nowMs = T0 + 2 * DAY;
  const first = requireUsage(await sessionQuotaUsage(stateDir, {}, SESSION, nowMs, fake.seams));
  assert.equal(fake.sessionDirReads(), 2);
  const second = requireUsage(
    await sessionQuotaUsage(stateDir, {}, SESSION, nowMs + 60_000, fake.seams),
  );
  assert.equal(fake.sessionDirReads(), 4, "a walk at the cooldown boundary is not reused");
  assert.equal(second.checkpointBytes, first.checkpointBytes);
});

void test("cached walks still project exhaustion at the caller nowMs", async () => {
  const stateDir = "/fake/quota-projection-now";
  const fake = countingSeams(stateDir, false);
  const nowMs = T0 + 2 * DAY;
  const first = requireUsage(await sessionQuotaUsage(stateDir, {}, SESSION, nowMs, fake.seams));
  const projection1 = first.projection;
  if (projection1.kind !== "projected") {
    throw new Error(`expected a projected exhaustion, got ${projection1.kind}`);
  }
  const second = requireUsage(
    await sessionQuotaUsage(stateDir, {}, SESSION, nowMs + 30_000, fake.seams),
  );
  assert.equal(fake.sessionDirReads(), 2, "the second call reused the cached walk");
  assert.equal(second.checkpointBytes, first.checkpointBytes);
  const projection2 = second.projection;
  if (projection2.kind !== "projected") {
    throw new Error(`expected a projected exhaustion, got ${projection2.kind}`);
  }
  assert.ok(
    projection2.dailyGrowthBytes < projection1.dailyGrowthBytes,
    "a later nowMs spreads the same bytes over a longer span",
  );
});

void test("a rejected walk clears the entry so the next call retries", async () => {
  const stateDir = "/fake/quota-walk-retry";
  const fake = countingSeams(stateDir, false);
  const nowMs = T0 + 2 * DAY;
  fake.setStatFailure(true);
  const failed = await sessionQuotaUsage(stateDir, {}, SESSION, nowMs, fake.seams);
  assert.equal(failed, undefined);
  fake.setStatFailure(false);
  const retried = requireUsage(await sessionQuotaUsage(stateDir, {}, SESSION, nowMs, fake.seams));
  assert.equal(retried.checkpointBytes, 440);
  assert.equal(retried.checkpoints, 2);
});
