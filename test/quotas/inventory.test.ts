// State inventory walker (Phase 62): per-project usage and per-stack bytes over real
// temporary directories. Hermetic: local filesystem only, no daemon, no Podman.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
    readdir: () => Promise.reject(Object.assign(new Error("absent"), { code: "ENOENT" })),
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

void test("listCheckpointRecords refuses what it cannot read instead of reporting fewer checkpoints", async () => {
  const fail = (): Promise<never> => Promise.reject(Object.assign(new Error("too many open files"), { code: "EMFILE" }));
  const removeDir = (): Promise<void> => Promise.resolve();
  const entry = (name: string, isDirectory: boolean): Promise<readonly { name: string; isDirectory: boolean }[]> =>
    Promise.resolve([{ name, isDirectory }]);
  const sessionDirUnreadable: FsSeams = { readdir: fail, stat: () => Promise.resolve(undefined), removeDir };
  const manifestUnreadable: FsSeams = {
    readdir: (dir) => (dir.endsWith("c1") ? Promise.resolve([]) : entry("c1", true)),
    stat: fail,
    removeDir,
  };
  const checkpointUnreadable: FsSeams = {
    readdir: (dir) => (dir.endsWith("c1") ? fail() : entry("c1", true)),
    stat: () => Promise.resolve({ bytes: 1, mtimeMs: 1 }),
    removeDir,
  };
  for (const seams of [sessionDirUnreadable, manifestUnreadable, checkpointUnreadable]) {
    await assert.rejects(listCheckpointRecords("/state", "s", seams), { code: "POLICY_DENIED" });
  }
});

void test("SPE-51270: duBytes sums a wide tree with directory reads in flight in parallel", async () => {
  // An in-memory tree: a root with 8 subdirectories, each holding 4 files of 10 bytes and
  // 2 nested directories with 1 file of 5 bytes. The readdir seam yields to the event loop
  // on every call and records how many reads were ever in flight at once.
  const tree = new Map<string, readonly { name: string; isDirectory: boolean }[]>();
  const files = new Map<string, number>();
  const rootEntries: { name: string; isDirectory: boolean }[] = [];
  for (let d = 0; d < 8; d += 1) {
    const dir = `/root/d${String(d)}`;
    rootEntries.push({ name: `d${String(d)}`, isDirectory: true });
    const entries: { name: string; isDirectory: boolean }[] = [];
    for (let f = 0; f < 4; f += 1) {
      entries.push({ name: `f${String(f)}`, isDirectory: false });
      files.set(`${dir}/f${String(f)}`, 10);
    }
    for (let n = 0; n < 2; n += 1) {
      const nested = `${dir}/n${String(n)}`;
      entries.push({ name: `n${String(n)}`, isDirectory: true });
      tree.set(nested, [{ name: "leaf", isDirectory: false }]);
      files.set(`${nested}/leaf`, 5);
    }
    tree.set(dir, entries);
  }
  tree.set("/root", rootEntries);
  let inFlight = 0;
  let maxInFlight = 0;
  const seams: FsSeams = {
    readdir: async (dir) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight -= 1;
      const entries = tree.get(dir);
      if (entries === undefined) {
        throw new Error(`no such directory: ${dir}`);
      }
      return entries;
    },
    stat: (path) => {
      const bytes = files.get(path);
      return Promise.resolve(bytes === undefined ? undefined : { bytes, mtimeMs: 0 });
    },
    removeDir: () => Promise.resolve(),
  };
  assert.equal(await duBytes("/root", seams), 8 * (4 * 10 + 2 * 5), "the parallel walk sums the same total as the sequential one");
  assert.ok(maxInFlight > 1, `directory reads overlapped (max in flight ${String(maxInFlight)})`);
  assert.equal(await duBytes("/missing", seams), 0, "a missing directory still reads as zero");
});

void test("a link counts as itself, not as the file it points to", async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-du-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  writeFileSync(join(base, "big"), Buffer.alloc(64 * 1024));
  mkdirSync(join(base, "tree"));
  symlinkSync("../big", join(base, "tree", "link"));
  assert.equal(await duBytes(join(base, "tree")), "../big".length);
});

void test("a strict walk refuses a directory it cannot read, a report walk counts it as zero", async () => {
  const denied: FsSeams = {
    readdir: () => Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" })),
    stat: () => Promise.resolve(undefined),
    removeDir: () => Promise.resolve(),
  };
  assert.equal(await duBytes("/x", denied), 0);
  await assert.rejects(duBytes("/x", denied, { strict: true }), { code: "POLICY_DENIED" });
});

void test("a report walk that is told of unreadable directories still counts the readable remainder", async () => {
  const seams: FsSeams = {
    readdir: (dir) =>
      dir === "/x"
        ? Promise.resolve([{ name: "locked", isDirectory: true }, { name: "file", isDirectory: false }])
        : Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" })),
    stat: () => Promise.resolve({ bytes: 7, mtimeMs: 0 }),
    removeDir: () => Promise.resolve(),
  };
  let unreadable = 0;
  assert.equal(await duBytes("/x", seams, { onUnreadable: () => void (unreadable += 1) }), 7);
  assert.equal(unreadable, 1);
});
