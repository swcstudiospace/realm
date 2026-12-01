// State inventory walker (Phase 62): per-project usage and per-stack bytes over real
// temporary directories. Hermetic: local filesystem only, no daemon, no Podman.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectStateInventory, duBytes, listCheckpointRecords, type FsSeams, type SessionInventory } from "../../src/quotas/inventory.js";

// Indexed access can be absent per the types, so the missing-session case throws
// here instead of reading through an optional chain: the test still fails loudly.
function requireSession(sessions: readonly SessionInventory[], index: number): SessionInventory {
  const session = sessions[index];
  if (session === undefined) {
    throw new Error(`expected an inventoried session at index ${String(index)}`);
  }
  return session;
}

function layout(t: TestContext): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-inventory-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  return base;
}

function writeBytes(path: string, bytes: number): void {
  writeFileSync(path, Buffer.alloc(bytes, 0x61));
}

void test("a missing state directory inventories as empty", async (t) => {
  const base = layout(t);
  const inventory = await collectStateInventory(join(base, "absent"));
  assert.deepEqual(inventory.sessions, []);
  assert.equal(inventory.totalBytes, 0);
  assert.equal(inventory.stacks["checkpoints"], 0);
});

void test("sessions inventory per-project checkpoints, bound flags and stack bytes", async (t) => {
  const base = layout(t);
  const stateDir = join(base, "state");
  mkdirSync(join(stateDir, "sessions"), { recursive: true });
  mkdirSync(join(stateDir, "workspaces"), { recursive: true });
  writeFileSync(join(stateDir, "sessions", "pa.json"), JSON.stringify({ sessionId: "pa" }));
  writeFileSync(join(stateDir, "sessions", "pb.json"), JSON.stringify({ sessionId: "pb" }));
  writeFileSync(join(stateDir, "workspaces", "pa.json"), JSON.stringify({ sessionId: "pa" }));
  const c1 = join(stateDir, "checkpoints", "pa", "c1");
  mkdirSync(join(c1, "tree"), { recursive: true });
  writeFileSync(join(c1, "manifest.json"), JSON.stringify({ schema: 1, entries: [] }));
  writeBytes(join(c1, "tree", "file.txt"), 100);
  const c2 = join(stateDir, "checkpoints", "pa", "c2");
  mkdirSync(join(c2, "tree"), { recursive: true });
  writeFileSync(join(c2, "manifest.json"), JSON.stringify({ schema: 1, entries: [] }));
  writeBytes(join(c2, "tree", "file.txt"), 300);
  mkdirSync(join(stateDir, "bin"), { recursive: true });
  writeBytes(join(stateDir, "bin", "tool"), 50);

  const inventory = await collectStateInventory(stateDir);
  assert.equal(inventory.stateDir, stateDir);
  assert.deepEqual(
    inventory.sessions.map((session) => session.sessionId),
    ["pa", "pb"],
  );
  const pa = requireSession(inventory.sessions, 0);
  assert.equal(pa.bound, true);
  assert.equal(pa.checkpoints.length, 2);
  assert.ok(pa.checkpointBytes >= 400, "checkpoint bytes cover both trees");
  const pb = requireSession(inventory.sessions, 1);
  assert.equal(pb.bound, false);
  assert.deepEqual(pb.checkpoints, []);
  assert.equal(pb.checkpointBytes, 0);
  assert.ok((inventory.stacks["checkpoints"] ?? 0) >= 400);
  assert.equal(inventory.stacks["sessions"], inventory.sessions.reduce((sum, session) => sum + session.recordBytes, 0));
  assert.ok(inventory.totalBytes >= (inventory.stacks["checkpoints"] ?? 0) + 50);
});

void test("listCheckpointRecords marks manifest-less dirs partial and sorts oldest-first", async (t) => {
  const base = layout(t);
  const stateDir = join(base, "state");
  const c1 = join(stateDir, "checkpoints", "ps", "c1");
  mkdirSync(join(c1, "tree"), { recursive: true });
  writeFileSync(join(c1, "manifest.json"), JSON.stringify({ schema: 1, entries: [] }));
  writeBytes(join(c1, "tree", "file.txt"), 10);
  const partial = join(stateDir, "checkpoints", "ps", "partial");
  mkdirSync(join(partial, "tree"), { recursive: true });
  writeBytes(join(partial, "tree", "file.txt"), 20);

  const records = await listCheckpointRecords(stateDir, "ps");
  assert.deepEqual(
    records.map((record) => `${record.id}:${String(record.complete)}`),
    ["c1:true", "partial:false"],
  );
  assert.ok(records.every((record) => record.bytes > 0));
});

void test("listCheckpointRecords on an absent session reads as empty", async (t) => {
  const base = layout(t);
  assert.deepEqual(await listCheckpointRecords(join(base, "state"), "absent"), []);
});

void test("a sessions path that is a file instead of a directory inventories as empty", async (t) => {
  const base = layout(t);
  const stateDir = join(base, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "sessions"), "not a directory");
  const inventory = await collectStateInventory(stateDir);
  assert.deepEqual(inventory.sessions, []);
  assert.equal(inventory.totalBytes > 0, true);
});
void test("a checkpoint dir with no session record surfaces bound=false with checkpoints counted", async (t) => {
  const base = layout(t);
  const stateDir = join(base, "state");
  mkdirSync(join(stateDir, "sessions"), { recursive: true });
  const orphan = join(stateDir, "checkpoints", "ghost", "c1");
  mkdirSync(join(orphan, "tree"), { recursive: true });
  writeFileSync(join(orphan, "manifest.json"), JSON.stringify({ schema: 1, entries: [] }));
  writeBytes(join(orphan, "tree", "file.txt"), 64);

  const inventory = await collectStateInventory(stateDir);
  assert.deepEqual(
    inventory.sessions.map((session) => session.sessionId),
    ["ghost"],
  );
  const session = requireSession(inventory.sessions, 0);
  assert.equal(session.bound, false);
  assert.equal(session.recordBytes, 0);
  assert.equal(session.checkpoints.length, 1);
  assert.ok(session.checkpointBytes >= 64, "checkpoint bytes cover the orphan tree");
});

void test("fake seams read absent stack dirs as zero and never throw", async () => {
  const missing: FsSeams = {
    readdir: () => Promise.reject(new Error("ENOENT")),
    stat: () => Promise.resolve(undefined),
    removeDir: () => Promise.resolve(),
  };
  assert.equal(await duBytes("absent", missing), 0);
  assert.deepEqual(await listCheckpointRecords("absent", "s", missing), []);
  const inventory = await collectStateInventory("absent", missing);
  assert.deepEqual(inventory.sessions, []);
  assert.equal(inventory.totalBytes, 0);
  assert.ok(Object.values(inventory.stacks).every((bytes) => bytes === 0));
});
