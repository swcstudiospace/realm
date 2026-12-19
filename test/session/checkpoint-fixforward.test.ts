// Fix-forward of the Realm 20 checkpoint mechanisms (FF-S-2, -4, -6, -7, -12, -13): the stop-free boundary snapshot, what a
// scan records instead of refusing, the manifest published whole, the undo of a failed lineage write, the iteration key and
// staleness of a repeated boundary, and the clean-room staging directory left out of every scan. Real workspace, real state
// directory, the real checkpoint library.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import { bindRoot } from "../../src/fs/root.js";
import {
  restoreWorkspace,
  scanWorkspaceEntries,
  snapshotWorkspace,
  type SandboxRunning,
} from "../../src/session/checkpoint.js";
import { snapshotRecorded, takeBoundarySnapshot } from "../../src/session/checkpoint-lineage.js";
import { type LineageIo, LineageStore, lineageFileOf } from "../../src/session/lineage.js";
import { checkpointDirOf, checkpointSessionDirOf, sessionIdOfWorkspace } from "../../src/session/paths.js";
import { writeWorkspaceEntry, type WorkspaceEntry } from "../../src/session/workspace-registry.js";
import { CLEAN_ROOM_STAGE_DIR } from "../../src/session/workspace-scan-rules.js";

interface Fixture {
  readonly base: string;
  readonly ws: string;
  readonly state: string;
  readonly entry: WorkspaceEntry;
  readonly sessionId: string;
}

function fixture(t: TestContext): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-ff-checkpoint-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const ws = join(base, "ws");
  mkdirSync(ws);
  writeFileSync(join(ws, "a.txt"), "alpha");
  const state = join(base, "state");
  const entry = writeWorkspaceEntry(state, bindRoot(ws), sessionIdOfWorkspace(ws));
  return { base, ws, state, entry, sessionId: entry.sessionId };
}

function scope(f: Fixture, sandboxRunning: SandboxRunning = () => false) {
  return { entry: f.entry, stateRoot: f.state, sandboxRunning };
}

function codeIs(code: ErrorCode): (error: unknown) => boolean {
  return (error) => error instanceof RealmError && error.code === code;
}

function makeFifo(path: string): void {
  const made = spawnSync("mkfifo", [path], { encoding: "utf8" });
  if (made.error !== undefined || made.status !== 0) {
    throw new Error(`mkfifo (coreutils) is required to create ${path}`);
  }
}

// ---- FF-S-2: the boundary snapshot is stop-free ----------------------------------------------------------------------

void test("FF-S-2: a hot boundary snapshot is taken while the sandbox runs, and a plain one is still refused", async (t) => {
  const f = fixture(t);
  const running: SandboxRunning = () => true;
  await assert.rejects(takeBoundarySnapshot({ ...scope(f, running), phase: "plan" }), codeIs("LOCK_CONFLICT"));
  const hot = await takeBoundarySnapshot({ ...scope(f, running), phase: "plan", hot: true });
  assert.equal(hot.reused, false);
  assert.equal(new LineageStore(f.state, f.sessionId).verify().ok, true);
  // A restore of it still needs the sandbox stopped.
  writeFileSync(join(f.ws, "a.txt"), "changed");
  await assert.rejects(
    restoreWorkspace({ ...scope(f, running), checkpointId: hot.checkpointId }),
    codeIs("LOCK_CONFLICT"),
  );
  assert.equal(readFileSync(join(f.ws, "a.txt"), "utf8"), "changed");
});

void test("FF-S-2: a hot snapshot does not run the recovery of a crashed restore, which needs a stopped sandbox", async (t) => {
  const f = fixture(t);
  const sessionDir = checkpointSessionDirOf(f.state, f.sessionId);
  mkdirSync(join(sessionDir, ".restore-deadbeef"), { recursive: true });
  await assert.rejects(snapshotWorkspace({ ...scope(f), checkpointId: "c1", hot: true }), codeIs("LOCK_CONFLICT"));
  assert.equal(existsSync(join(sessionDir, ".restore-deadbeef")), true, "the work directory is left for the stopped recovery");
  await snapshotWorkspace({ ...scope(f), checkpointId: "c1" });
  assert.equal(existsSync(join(sessionDir, ".restore-deadbeef")), false);
});

// ---- FF-S-4: a scan records, it does not refuse ----------------------------------------------------------------------

void test("FF-S-4: a FIFO in the workspace is left out of the snapshot with a warning, and the reset scan still reads the tree", async (t) => {
  const f = fixture(t);
  makeFifo(join(f.ws, "pipe"));
  const result = await snapshotWorkspace({ ...scope(f), checkpointId: "c1" });
  assert.deepEqual(result.manifest.entries.map((entry) => entry.path), ["a.txt"]);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0] ?? "", /^POLICY_DENIED: pipe /);
  assert.equal(existsSync(join(checkpointDirOf(f.state, f.sessionId, "c1"), "tree", "pipe")), false);
  const entries = await scanWorkspaceEntries(bindRoot(f.ws));
  assert.deepEqual(entries.map((entry) => entry.path), ["a.txt"]);

  // A restore does not capture it either, and is not blocked by it.
  writeFileSync(join(f.ws, "a.txt"), "changed");
  await restoreWorkspace({ ...scope(f), checkpointId: "c1" });
  assert.equal(readFileSync(join(f.ws, "a.txt"), "utf8"), "alpha");
});

// ---- FF-S-6: the manifest is published whole -------------------------------------------------------------------------

void test("FF-S-6: a committed checkpoint holds its tree and one manifest, and a leftover temporary manifest is a partial", async (t) => {
  const f = fixture(t);
  await snapshotWorkspace({ ...scope(f), checkpointId: "c1" });
  const dir = checkpointDirOf(f.state, f.sessionId, "c1");
  assert.deepEqual(readdirSync(dir).sort(), ["manifest.json", "tree"], "no temporary manifest is left behind");
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as { entries: { path: string }[] };
  assert.deepEqual(manifest.entries.map((entry) => entry.path), ["a.txt"]);

  // A crash before the rename leaves a temporary manifest and no manifest.json: the directory is a partial checkpoint, which
  // the next snapshot of that id removes, so a torn manifest can never be adopted as the checkpoint.
  const crashed = checkpointDirOf(f.state, f.sessionId, "c2");
  mkdirSync(crashed, { recursive: true });
  writeFileSync(join(crashed, "manifest.json.tmp-0123456789abcdef"), '{"schema":1,"entr');
  await snapshotWorkspace({ ...scope(f), checkpointId: "c2" });
  assert.deepEqual(readdirSync(crashed).sort(), ["manifest.json", "tree"]);
});

// ---- FF-S-7: the undo of a failed lineage write ----------------------------------------------------------------------

// A publish that, like a racing call that won, leaves the lineage file the scratch store wrote, then fails its own rename.
function racedLineage(scratchState: string, checkpointId: string): LineageIo {
  const scratch = new LineageStore(scratchState, "scratch");
  scratch.add({ kind: "create", checkpointId, contentDigest: "a".repeat(64) });
  const text = readFileSync(lineageFileOf(scratchState, "scratch"), "utf8");
  return {
    writeNew(path, content) {
      writeFileSync(path, content, { flag: "wx" });
    },
    rename(_from, to) {
      writeFileSync(to, text);
      throw new Error("rename refused");
    },
  };
}

void test("FF-S-7: a failed lineage write does not remove a checkpoint that a node of the lineage names", async (t) => {
  const f = fixture(t);
  const io = racedLineage(join(f.base, "scratch-state"), "mine");
  await assert.rejects(snapshotRecorded({ ...scope(f), checkpointId: "mine", lineage: { io } }), codeIs("WRITE_NOT_ATOMIC"));
  assert.equal(existsSync(checkpointDirOf(f.state, f.sessionId, "mine")), true, "the checkpoint the other node points at is kept");
  assert.equal(new LineageStore(f.state, f.sessionId).nodeOfCheckpoint("mine")?.kind, "create");
});

void test("FF-S-7: the node of a create is a child of the lineage head at the time of the snapshot", async (t) => {
  const f = fixture(t);
  // While the snapshot runs (the library asks whether the sandbox runs, under its lock), another call appends a node.
  const scratch = new LineageStore(join(f.base, "scratch-state"), "scratch");
  scratch.add({ kind: "create", checkpointId: "other", contentDigest: "b".repeat(64) });
  const other = readFileSync(lineageFileOf(join(f.base, "scratch-state"), "scratch"), "utf8");
  mkdirSync(checkpointSessionDirOf(f.state, f.sessionId), { recursive: true });
  let appended = false;
  const sandboxRunning: SandboxRunning = () => {
    if (!appended) {
      appended = true;
      writeFileSync(lineageFileOf(f.state, f.sessionId), other);
    }
    return false;
  };
  await snapshotRecorded({ ...scope(f, sandboxRunning), checkpointId: "mine" });
  const store = new LineageStore(f.state, f.sessionId);
  assert.deepEqual(store.get("mine")?.parents, [], "the lineage was empty when the snapshot was taken: the node is a root");
  assert.equal(store.list().length, 2);
});

// ---- FF-S-12: the iteration key and the staleness of a repeat --------------------------------------------------------

void test("FF-S-12: a repeat reports whether the workspace still matches, and a new iteration takes a new snapshot", async (t) => {
  const f = fixture(t);
  const first = await takeBoundarySnapshot({ ...scope(f), phase: "build" });
  assert.equal(first.stale, undefined, "a snapshot just taken has no staleness to report");
  assert.match(first.checkpointId, /^bnd-[0-9a-f]{24}$/);

  const unchanged = await takeBoundarySnapshot({ ...scope(f), phase: "build" });
  assert.equal(unchanged.reused, true);
  assert.equal(unchanged.stale, false);
  assert.equal(unchanged.warnings.length, 0);

  writeFileSync(join(f.ws, "a.txt"), "the second pass");
  const stale = await takeBoundarySnapshot({ ...scope(f), phase: "build" });
  assert.equal(stale.reused, true);
  assert.equal(stale.nodeId, first.nodeId, "the repeat still returns the first snapshot");
  assert.equal(stale.stale, true);
  assert.match(stale.warnings[0] ?? "", /^STALE_BOUNDARY: /);

  const second = await takeBoundarySnapshot({ ...scope(f), phase: "build", iteration: "2" });
  assert.equal(second.reused, false);
  assert.equal(second.iteration, "2");
  assert.notEqual(second.checkpointId, first.checkpointId);
  assert.notEqual(second.contentDigest, first.contentDigest, "the second pass was captured");
  assert.deepEqual(second.parents, [first.nodeId]);

  const repeatSecond = await takeBoundarySnapshot({ ...scope(f), phase: "build", iteration: "2" });
  assert.equal(repeatSecond.reused, true);
  assert.equal(repeatSecond.stale, false);
  assert.equal(repeatSecond.nodeId, second.nodeId);
  assert.equal(new LineageStore(f.state, f.sessionId).verify().ok, true);
});

void test("FF-S-12: an iteration outside the safe set is refused before any effect", async (t) => {
  const f = fixture(t);
  await assert.rejects(takeBoundarySnapshot({ ...scope(f), phase: "build", iteration: "../x" }), codeIs("SCHEMA_INVALID"));
  assert.equal(existsSync(checkpointSessionDirOf(f.state, f.sessionId)), false);
});

// ---- FF-S-13: the clean-room staging directory is not workspace content ---------------------------------------------

void test("FF-S-13: the clean-room staging directory is left out of a snapshot and survives a restore", async (t) => {
  const f = fixture(t);
  mkdirSync(join(f.ws, CLEAN_ROOM_STAGE_DIR, "room1"), { recursive: true });
  writeFileSync(join(f.ws, CLEAN_ROOM_STAGE_DIR, "room1", "staged.txt"), "a copy a clean room is running on");
  const before = await scanWorkspaceEntries(bindRoot(f.ws));
  assert.deepEqual(before.map((entry) => entry.path), ["a.txt"], "the reset digest never sees the staged copy");

  const result = await snapshotWorkspace({ ...scope(f), checkpointId: "c1" });
  assert.deepEqual(result.manifest.entries.map((entry) => entry.path), ["a.txt"]);
  assert.equal(existsSync(join(checkpointDirOf(f.state, f.sessionId, "c1"), "tree", CLEAN_ROOM_STAGE_DIR)), false);

  writeFileSync(join(f.ws, "a.txt"), "changed");
  await restoreWorkspace({ ...scope(f), checkpointId: "c1" });
  assert.equal(readFileSync(join(f.ws, "a.txt"), "utf8"), "alpha");
  assert.equal(
    readFileSync(join(f.ws, CLEAN_ROOM_STAGE_DIR, "room1", "staged.txt"), "utf8"),
    "a copy a clean room is running on",
    "a running clean room's staged copy is not moved aside or deleted by the restore",
  );
});
