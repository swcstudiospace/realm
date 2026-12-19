// Lineage rotation (FF-S-14) and the lineage head anchored in the audit chain (FF-S-5). Real files in a temporary state
// directory; the only seams are the store's clock and its size bound.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LineageStore, lineageFileOf } from "../../src/session/lineage.js";
import { checkpointSessionDirOf } from "../../src/session/paths.js";

const SESSION = "p0123456789ab";

interface Fixture {
  readonly state: string;
  readonly sessionDir: string;
  readonly file: string;
}

function fixture(t: TestContext): Fixture {
  const state = realpathSync(mkdtempSync(join(tmpdir(), "realm-lineage-rotation-")));
  t.after(() => {
    rmSync(state, { recursive: true, force: true });
  });
  const sessionDir = checkpointSessionDirOf(state, SESSION);
  mkdirSync(sessionDir, { recursive: true });
  return { state, sessionDir, file: lineageFileOf(state, SESSION) };
}

function clock(): () => Date {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 11, 19, 0, 0, tick++));
}

function add(store: LineageStore, id: string): void {
  store.add({ kind: "create", checkpointId: id, contentDigest: "a".repeat(64) });
}

function archives(f: Fixture): string[] {
  return readdirSync(f.sessionDir).filter((name) => name.startsWith("lineage.archive-")).sort();
}

// One node line is about 400 bytes, so three fit under this bound and the fourth rotates.
const SMALL = 1300;

void test("FF-S-14: a full lineage is archived and continued instead of refused, and the chain runs across the files", (t) => {
  const f = fixture(t);
  const store = new LineageStore(f.state, SESSION, { now: clock(), maxBytes: SMALL });
  for (const id of ["n1", "n2", "n3"]) {
    add(store, id);
  }
  assert.deepEqual(archives(f), [], "nothing rotates while the file fits");
  const beforeRotation = store.verify();
  assert.equal(beforeRotation.ok, true);

  add(store, "n4");
  assert.deepEqual(archives(f), ["lineage.archive-3.jsonl"], "the archive is named by the seq of its head");
  const nodes = store.list();
  assert.deepEqual(nodes.map((node) => [node.seq, node.kind]), [[4, "continuation"], [5, "create"]]);
  assert.equal(nodes[0]?.prev, beforeRotation.head, "the continuation names the archived head's hash");
  assert.deepEqual(nodes[1]?.parents, ["continuation:4"]);
  assert.equal(readFileSync(join(f.sessionDir, "lineage.archive-3.jsonl"), "utf8").trimEnd().split("\n").length, 3);

  const verified = store.verify();
  assert.equal(verified.ok, true, JSON.stringify(verified.issues));
  assert.equal(verified.records, 2);

  // The lineage keeps growing past the rotation, with seqs that never repeat.
  add(store, "n5");
  assert.deepEqual(store.list().map((node) => node.seq), [4, 5, 6]);
  assert.equal(store.verify().ok, true);
});

void test("FF-S-14: a second rotation archives the live segment under its own head seq", (t) => {
  const f = fixture(t);
  const store = new LineageStore(f.state, SESSION, { now: clock(), maxBytes: SMALL });
  for (let index = 1; index <= 7; index += 1) {
    add(store, `n${String(index)}`);
  }
  assert.deepEqual(archives(f), ["lineage.archive-3.jsonl", "lineage.archive-6.jsonl"]);
  assert.equal(store.verify().ok, true);
  const seqs = store.list().map((node) => node.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  assert.equal(seqs[seqs.length - 1], 9, "seven nodes and two continuation nodes");
});

void test("FF-S-14: verify reports a continuation whose archive is missing or does not end at the hash it names", (t) => {
  const f = fixture(t);
  const store = new LineageStore(f.state, SESSION, { now: clock(), maxBytes: SMALL });
  for (const id of ["n1", "n2", "n3", "n4"]) {
    add(store, id);
  }
  const archive = join(f.sessionDir, "lineage.archive-3.jsonl");
  const text = readFileSync(archive, "utf8");

  writeFileSync(archive, text.split("\n").slice(0, 2).join("\n") + "\n");
  assert.ok(store.verify().issues.some((issue) => issue.kind === "archive-mismatch"), "a shortened archive is a finding");
  rmSync(archive);
  assert.ok(store.verify().issues.some((issue) => issue.kind === "archive-mismatch"), "a missing archive is a finding");
  writeFileSync(archive, text);
  assert.equal(store.verify().ok, true);
});

void test("FF-S-5: a lineage that was deleted or cut back is a finding once the audit chain anchored its head", (t) => {
  const f = fixture(t);
  const store = new LineageStore(f.state, SESSION, { now: clock() });
  add(store, "n1");
  add(store, "n2");
  const text = readFileSync(f.file, "utf8");
  assert.equal(store.verify().ok, true);

  // Cut back to the first node: a valid chain on its own, but the audit chain anchored seq 2.
  writeFileSync(f.file, `${text.split("\n")[0] ?? ""}\n`);
  assert.deepEqual(store.verify().issues, [{ kind: "anchor-mismatch", seq: 2 }]);

  // Deleted outright: an absent lineage no longer verifies as an empty one.
  rmSync(f.file);
  assert.equal(existsSync(f.file), false);
  const gone = store.verify();
  assert.equal(gone.ok, false);
  assert.deepEqual(gone.issues, [{ kind: "anchor-mismatch", seq: 2 }]);

  // Replaced by a different chain of the same length: the hash at the anchored seq differs.
  const other = new LineageStore(f.state, "other-session", { now: clock() });
  add(other, "x1");
  add(other, "x2");
  writeFileSync(f.file, readFileSync(lineageFileOf(f.state, "other-session"), "utf8"));
  assert.deepEqual(store.verify().issues, [{ kind: "anchor-mismatch", seq: 2 }]);

  writeFileSync(f.file, text);
  assert.equal(store.verify().ok, true);
});

void test("FF-S-5: a session that never anchored a node still verifies as empty", (t) => {
  const f = fixture(t);
  const store = new LineageStore(f.state, SESSION);
  assert.equal(store.verify().ok, true);
  assert.equal(store.verify().head, null);
});
