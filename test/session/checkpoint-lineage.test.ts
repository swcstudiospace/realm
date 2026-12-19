// The checkpoint library paired with the lineage (E2 boundary snapshots, E8 lineage edges). Real workspace, real state
// directory, the real checkpoint library: the seams are the sandbox predicate and the lineage publish I/O.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import { bindRoot } from "../../src/fs/root.js";
import { restoreWorkspace, snapshotWorkspace, type SandboxRunning } from "../../src/session/checkpoint.js";
import {
  restoreRecorded,
  snapshotRecorded,
  takeBoundarySnapshot,
} from "../../src/session/checkpoint-lineage.js";
import { LineageStore, type LineageIo, checkpointContentDigest, lineageFileOf } from "../../src/session/lineage.js";
import { checkpointDirOf, checkpointSessionDirOf, sessionIdOfWorkspace } from "../../src/session/paths.js";
import { writeWorkspaceEntry, type WorkspaceEntry } from "../../src/session/workspace-registry.js";

interface Fixture {
  readonly ws: string;
  readonly state: string;
  readonly entry: WorkspaceEntry;
  readonly sessionId: string;
}

function fixture(t: TestContext): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-boundary-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const ws = join(base, "ws");
  mkdirSync(ws);
  writeFileSync(join(ws, "a.txt"), "alpha");
  const state = join(base, "state");
  const entry = writeWorkspaceEntry(state, bindRoot(ws), sessionIdOfWorkspace(ws));
  return { ws, state, entry, sessionId: entry.sessionId };
}

function scope(f: Fixture, sandboxRunning: SandboxRunning = () => false) {
  return { entry: f.entry, stateRoot: f.state, sandboxRunning };
}

function codeIs(code: ErrorCode): (error: unknown) => boolean {
  return (error) => error instanceof RealmError && error.code === code;
}

function lineageOf(f: Fixture): LineageStore {
  return new LineageStore(f.state, f.sessionId);
}

function checkpointNames(f: Fixture): string[] {
  const dir = checkpointSessionDirOf(f.state, f.sessionId);
  return existsSync(dir) ? readdirSync(dir).filter((name) => !name.startsWith(".") && !name.endsWith(".jsonl")) : [];
}

function leftovers(f: Fixture): string[] {
  const dir = checkpointSessionDirOf(f.state, f.sessionId);
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith(".lineage.tmp-") || name.startsWith(".restore-")) : [];
}

// A publish I/O whose rename fails, so a node is never written but the temporary file was.
const failingRename: LineageIo = {
  writeNew(path, content) {
    writeFileSync(path, content, { flag: "wx" });
  },
  rename() {
    throw new Error("rename refused");
  },
};

const RECEIPT = "c".repeat(64);

void test("boundary: the first snapshot creates the checkpoint and a root node, the next has the first as its parent", async (t) => {
  const f = fixture(t);
  const first = await takeBoundarySnapshot({ ...scope(f), phase: "plan", receiptDigest: RECEIPT });
  assert.equal(first.reused, false);
  assert.equal(first.phase, "plan");
  assert.deepEqual(first.parents, []);
  assert.equal(first.receiptDigest, RECEIPT);
  assert.match(first.checkpointId, /^bnd-[0-9a-f]{24}$/);
  assert.equal(first.contentDigest, checkpointContentDigest(f.state, f.sessionId, first.checkpointId));
  assert.ok(existsSync(join(checkpointDirOf(f.state, f.sessionId, first.checkpointId), "manifest.json")));

  writeFileSync(join(f.ws, "b.txt"), "beta");
  const second = await takeBoundarySnapshot({ ...scope(f), phase: "build", label: "end" });
  assert.deepEqual(second.parents, [first.nodeId], "the parent is the previous boundary");
  assert.equal(second.label, "end");
  assert.equal(second.receiptDigest, undefined);
  assert.notEqual(second.contentDigest, first.contentDigest, "the workspace changed between the boundaries");
  assert.notEqual(second.checkpointId, first.checkpointId);

  const lineage = lineageOf(f);
  assert.deepEqual(
    lineage.list().map((node) => [node.seq, node.kind, node.phase, node.label, node.parents]),
    [
      [1, "boundary", "plan", undefined, []],
      [2, "boundary", "build", "end", [first.nodeId]],
    ],
  );
  assert.equal(lineage.verify().ok, true);
  assert.equal(second.hash, lineage.head()?.hash);
});

void test("boundary: a repeat for the same session, phase and label returns the same snapshot and takes nothing", async (t) => {
  const f = fixture(t);
  const first = await takeBoundarySnapshot({ ...scope(f), phase: "plan", label: "end" });
  writeFileSync(join(f.ws, "changed.txt"), "after the first snapshot");
  const again = await takeBoundarySnapshot({ ...scope(f), phase: "plan", label: "end", receiptDigest: RECEIPT });
  assert.equal(again.reused, true);
  assert.equal(again.checkpointId, first.checkpointId);
  assert.equal(again.nodeId, first.nodeId);
  assert.equal(again.hash, first.hash);
  assert.equal(again.contentDigest, first.contentDigest, "the repeat did not snapshot the changed workspace");
  assert.equal(again.receiptDigest, undefined, "the first snapshot's record stands");
  assert.equal(lineageOf(f).list().length, 1);
  assert.deepEqual(checkpointNames(f), [first.checkpointId]);
  // A repeat is still answered while the sandbox runs: it takes nothing.
  const whileRunning = await takeBoundarySnapshot({ ...scope(f, () => true), phase: "plan", label: "end" });
  assert.equal(whileRunning.reused, true);
  // The label is part of the key.
  const other = await takeBoundarySnapshot({ ...scope(f), phase: "plan" });
  assert.equal(other.reused, false);
  assert.notEqual(other.checkpointId, first.checkpointId);
  assert.deepEqual(other.parents, [first.nodeId]);
});

void test("boundary: a lineage write that fails leaves no node, no checkpoint and no temporary file, and a retry completes", async (t) => {
  const f = fixture(t);
  await assert.rejects(
    takeBoundarySnapshot({ ...scope(f), phase: "plan", lineage: { io: failingRename } }),
    codeIs("WRITE_NOT_ATOMIC"),
  );
  assert.deepEqual(checkpointNames(f), [], "the checkpoint the failed boundary took is removed");
  assert.equal(existsSync(lineageFileOf(f.state, f.sessionId)), false);
  assert.deepEqual(leftovers(f), []);
  const retry = await takeBoundarySnapshot({ ...scope(f), phase: "plan" });
  assert.equal(retry.reused, false);
  assert.equal(lineageOf(f).list().length, 1);
  assert.equal(lineageOf(f).verify().ok, true);
});

void test("boundary: a snapshot the library refuses leaves no node and no marker, with the library's own code", async (t) => {
  const f = fixture(t);
  await assert.rejects(takeBoundarySnapshot({ ...scope(f, () => true), phase: "plan" }), codeIs("LOCK_CONFLICT"));
  await assert.rejects(
    takeBoundarySnapshot({
      ...scope(f, () => {
        throw new Error("daemon did not answer");
      }),
      phase: "plan",
    }),
    codeIs("REALM_NOT_ACTIVE"),
  );
  assert.deepEqual(checkpointNames(f), []);
  assert.equal(existsSync(lineageFileOf(f.state, f.sessionId)), false);
  assert.deepEqual(leftovers(f), []);
});

void test("boundary: a checkpoint committed without its node is adopted by the retry, with the digest read from the disk", async (t) => {
  const f = fixture(t);
  const first = await takeBoundarySnapshot({ ...scope(f), phase: "plan" });
  // A crash between the library's commit and the lineage write: the node is lost, the checkpoint stays.
  rmSync(lineageFileOf(f.state, f.sessionId));
  const retry = await takeBoundarySnapshot({ ...scope(f), phase: "plan" });
  assert.equal(retry.reused, false);
  assert.equal(retry.checkpointId, first.checkpointId);
  assert.equal(retry.contentDigest, first.contentDigest);
  assert.equal(lineageOf(f).list().length, 1);
  assert.equal(lineageOf(f).verify().ok, true);
});

void test("boundary: a repeat is refused when its checkpoint is gone or no longer matches its node", async (t) => {
  const f = fixture(t);
  const first = await takeBoundarySnapshot({ ...scope(f), phase: "plan" });
  const manifest = join(checkpointDirOf(f.state, f.sessionId, first.checkpointId), "manifest.json");
  const original = readFileSync(manifest, "utf8");
  writeFileSync(manifest, `${original}\n`);
  await assert.rejects(takeBoundarySnapshot({ ...scope(f), phase: "plan" }), codeIs("SCHEMA_INVALID"));
  rmSync(checkpointDirOf(f.state, f.sessionId, first.checkpointId), { recursive: true });
  await assert.rejects(takeBoundarySnapshot({ ...scope(f), phase: "plan" }), codeIs("SCHEMA_INVALID"));
  assert.equal(lineageOf(f).list().length, 1, "nothing was added");
});

void test("boundary: a lineage that does not verify refuses before anything is written", async (t) => {
  const f = fixture(t);
  await takeBoundarySnapshot({ ...scope(f), phase: "plan" });
  writeFileSync(lineageFileOf(f.state, f.sessionId), "not a record\n");
  await assert.rejects(takeBoundarySnapshot({ ...scope(f), phase: "build" }), codeIs("SCHEMA_INVALID"));
  assert.equal(checkpointNames(f).length, 1, "no checkpoint was taken for the refused boundary");
  await assert.rejects(snapshotRecorded({ ...scope(f), checkpointId: "manual" }), codeIs("SCHEMA_INVALID"));
  assert.equal(checkpointNames(f).length, 1);
});

void test("boundary: a phase, label or receipt digest outside the safe sets is refused before any effect", async (t) => {
  const f = fixture(t);
  for (const bad of [
    { phase: "has space" },
    { phase: "" },
    { phase: "../up" },
    { phase: "plan", label: "a/b" },
    { phase: "plan", receiptDigest: "not-a-digest" },
  ]) {
    await assert.rejects(takeBoundarySnapshot({ ...scope(f), ...bad }), codeIs("SCHEMA_INVALID"));
  }
  assert.deepEqual(checkpointNames(f), []);
  assert.equal(existsSync(lineageFileOf(f.state, f.sessionId)), false);
});

void test("boundary: one audit line per call, carrying the digest and no workspace content", async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.ws, "secret.txt"), "sk-live-should-never-appear");
  const first = await takeBoundarySnapshot({ ...scope(f), phase: "plan" });
  await takeBoundarySnapshot({ ...scope(f), phase: "plan" });
  const lines = readFileSync(join(f.state, "audit", `${f.sessionId}.jsonl`), "utf8").trimEnd().split("\n");
  // The published node anchors the lineage head (checkpoint.lineage), then one boundary line per call.
  assert.equal(lines.length, 3);
  const entries = lines.map((line) => JSON.parse(line) as { tool: string; outcome: string; phase: string; sha256: string; bytes?: number });
  for (const line of lines) {
    assert.ok(!line.includes("sk-live"));
  }
  const boundary = entries.filter((entry) => entry.tool === "checkpoint.boundary");
  assert.equal(boundary.length, 2);
  for (const entry of boundary) {
    assert.equal(entry.outcome, "ok");
    assert.equal(entry.phase, "result");
    assert.equal(entry.sha256, first.contentDigest);
  }
  const anchors = entries.filter((entry) => entry.tool === "checkpoint.lineage");
  assert.equal(anchors.length, 1);
  assert.equal(anchors[0]?.sha256, first.hash, "the anchor line carries the node's chain hash");
  assert.equal(anchors[0]?.bytes, first.seq);
});

void test("restore: a restore through the lineage adds a child of the node it restored, and the next boundary hangs off it", async (t) => {
  const f = fixture(t);
  await snapshotRecorded({ ...scope(f), checkpointId: "before" });
  writeFileSync(join(f.ws, "a.txt"), "changed");
  writeFileSync(join(f.ws, "extra.txt"), "extra");
  const restored = await restoreRecorded({ ...scope(f), checkpointId: "before" });
  assert.deepEqual(restored.warnings, []);
  assert.equal(readFileSync(join(f.ws, "a.txt"), "utf8"), "alpha");
  assert.equal(existsSync(join(f.ws, "extra.txt")), false);

  const nodes = lineageOf(f).list();
  assert.deepEqual(
    nodes.map((node) => [node.id, node.kind, node.checkpointId, node.parents]),
    [
      ["before", "create", "before", []],
      ["restore:2", "restore", "before", ["before"]],
    ],
  );
  assert.equal(nodes[1]?.contentDigest, nodes[0]?.contentDigest);
  assert.equal(nodes[0]?.hash, nodes[1]?.prev, "history is not rewritten: the first node is unchanged and chained");

  const boundary = await takeBoundarySnapshot({ ...scope(f), phase: "after-restore" });
  assert.deepEqual(boundary.parents, ["restore:2"]);
  assert.deepEqual(lineageOf(f).ancestors(boundary.nodeId), ["before", "restore:2"]);
  assert.equal(lineageOf(f).verify().ok, true);

  // Restoring again appends again: a restore is never idempotent, because each one is an event.
  await restoreRecorded({ ...scope(f), checkpointId: "before" });
  assert.deepEqual(lineageOf(f).get("restore:4")?.parents, ["before"]);
});

void test("restore: a checkpoint older than the lineage is adopted as a root before its restore node is added", async (t) => {
  const f = fixture(t);
  await snapshotWorkspace({ ...scope(f), checkpointId: "legacy" });
  writeFileSync(join(f.ws, "a.txt"), "changed");
  await restoreRecorded({ ...scope(f), checkpointId: "legacy" });
  assert.deepEqual(
    lineageOf(f).list().map((node) => [node.id, node.kind, node.parents]),
    [
      ["legacy", "adopted", []],
      ["restore:2", "restore", ["legacy"]],
    ],
  );
  assert.equal(lineageOf(f).verify().ok, true);
});

void test("restore: a lineage that cannot record the restore is a warning, and the restore stands", async (t) => {
  const f = fixture(t);
  await snapshotRecorded({ ...scope(f), checkpointId: "before" });
  writeFileSync(join(f.ws, "a.txt"), "changed");
  writeFileSync(lineageFileOf(f.state, f.sessionId), "damaged\n");
  const result = await restoreRecorded({ ...scope(f), checkpointId: "before" });
  assert.equal(readFileSync(join(f.ws, "a.txt"), "utf8"), "alpha");
  assert.deepEqual(result.warnings, [`SCHEMA_INVALID: ${lineageFileOf(f.state, f.sessionId)}`]);
});

void test("restore: a restore the library refuses records nothing", async (t) => {
  const f = fixture(t);
  await snapshotRecorded({ ...scope(f), checkpointId: "before" });
  const before = readFileSync(lineageFileOf(f.state, f.sessionId), "utf8");
  await assert.rejects(restoreRecorded({ ...scope(f, () => true), checkpointId: "before" }), codeIs("LOCK_CONFLICT"));
  await assert.rejects(restoreRecorded({ ...scope(f), checkpointId: "missing" }));
  assert.equal(readFileSync(lineageFileOf(f.state, f.sessionId), "utf8"), before);
});

void test("create: a recorded create returns what the library returns and adds a create node under the head", async (t) => {
  const f = fixture(t);
  const library = await snapshotWorkspace({ ...scope(f), checkpointId: "plain" });
  const recorded = await snapshotRecorded({ ...scope(f), checkpointId: "recorded" });
  assert.deepEqual(recorded.manifest, library.manifest);
  assert.deepEqual(recorded.warnings, library.warnings);
  // The library-only checkpoint has no node; the recorded one is a root because nothing was recorded before it.
  assert.deepEqual(
    lineageOf(f).list().map((node) => [node.id, node.kind, node.parents]),
    [["recorded", "create", []]],
  );
  const next = await snapshotRecorded({ ...scope(f), checkpointId: "next" });
  assert.equal(next.manifest.entries.length, library.manifest.entries.length);
  assert.deepEqual(lineageOf(f).get("next")?.parents, ["recorded"]);
});

void test("create: an id that is taken is still refused by the library and the lineage is unchanged", async (t) => {
  const f = fixture(t);
  await snapshotRecorded({ ...scope(f), checkpointId: "taken" });
  const before = readFileSync(lineageFileOf(f.state, f.sessionId), "utf8");
  await assert.rejects(snapshotRecorded({ ...scope(f), checkpointId: "taken" }), codeIs("SCHEMA_INVALID"));
  assert.equal(readFileSync(lineageFileOf(f.state, f.sessionId), "utf8"), before);
  assert.deepEqual(checkpointNames(f), ["taken"], "the first checkpoint was not removed by the refused second");
});

void test("create: a lineage write that fails removes the checkpoint the create took, so no orphan is left", async (t) => {
  const f = fixture(t);
  await assert.rejects(
    snapshotRecorded({ ...scope(f), checkpointId: "orphan", lineage: { io: failingRename } }),
    codeIs("WRITE_NOT_ATOMIC"),
  );
  assert.deepEqual(checkpointNames(f), []);
  assert.deepEqual(leftovers(f), []);
  assert.equal(existsSync(lineageFileOf(f.state, f.sessionId)), false);
});

void test("library semantics are unchanged: restoreWorkspace still restores without touching the lineage", async (t) => {
  const f = fixture(t);
  await snapshotWorkspace({ ...scope(f), checkpointId: "raw" });
  writeFileSync(join(f.ws, "a.txt"), "changed");
  await restoreWorkspace({ ...scope(f), checkpointId: "raw" });
  assert.equal(readFileSync(join(f.ws, "a.txt"), "utf8"), "alpha");
  assert.equal(existsSync(lineageFileOf(f.state, f.sessionId)), false);
});
