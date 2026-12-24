// Checkpoint lineage (E8): the persisted, hash-chained DAG of a session's snapshots. Every case runs against real files in a
// temporary state directory; the only seam is the publish I/O, used to fail a write part way.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import { acquireSessionLock, releaseSessionLock } from "../../src/session/checkpoint-lock.js";
import { LineageStore, type LineageIo, lineageFileOf } from "../../src/session/lineage.js";
import { checkpointDirOf, checkpointSessionDirOf } from "../../src/session/paths.js";

const SESSION = "p0123456789ab";

interface Fixture {
  readonly state: string;
  readonly sessionDir: string;
  readonly file: string;
}

function fixture(t: TestContext): Fixture {
  const state = realpathSync(mkdtempSync(join(tmpdir(), "realm-lineage-")));
  t.after(() => {
    rmSync(state, { recursive: true, force: true });
  });
  const sessionDir = checkpointSessionDirOf(state, SESSION);
  mkdirSync(sessionDir, { recursive: true });
  return { state, sessionDir, file: lineageFileOf(state, SESSION) };
}

// A clock that moves one second per read, so records are ordered and deterministic.
function clock(): () => Date {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 11, 19, 0, 0, tick++));
}

function storeOf(f: Fixture, io?: LineageIo): LineageStore {
  return new LineageStore(f.state, SESSION, { now: clock(), ...(io === undefined ? {} : { io }) });
}

// Writes a checkpoint's manifest and returns its content digest, the sha256 of the manifest's bytes.
function checkpoint(f: Fixture, id: string, content = id): string {
  const dir = checkpointDirOf(f.state, SESSION, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), `{"schema":1,"entries":[],"note":"${content}"}\n`);
  return createHash("sha256").update(readFileSync(join(dir, "manifest.json"))).digest("hex");
}

function codeIs(code: ErrorCode): (error: unknown) => boolean {
  return (error) => error instanceof RealmError && error.code === code;
}

function kinds(store: LineageStore): string[] {
  return store.verify().issues.map((issue) => issue.kind);
}

// The canonical form and record hash, restated here so a consumer's recomputation is proven from the record alone.
function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sealed(body: Record<string, unknown>): string {
  const hash = createHash("sha256").update(canonical({ domain: "realm-lineage-record", record: body }), "utf8").digest("hex");
  return `${canonical({ ...body, hash })}\n`;
}

function body(seq: number, prev: string, id: string, parents: string[], digest: string): Record<string, unknown> {
  return {
    schema: 1,
    seq,
    prev,
    id,
    kind: "create",
    checkpointId: id,
    parents,
    contentDigest: digest,
    createdAt: "2026-12-19T00:00:00.000Z",
  };
}

function hashOfLine(line: string): string {
  return (JSON.parse(line) as { hash: string }).hash;
}

const ZERO = "0".repeat(64);

// A diamond: root A, two branches B and C, and D that merges them.
function diamond(f: Fixture): LineageStore {
  const store = storeOf(f);
  store.add({ kind: "create", checkpointId: "A", contentDigest: checkpoint(f, "A"), parents: [] });
  store.add({ kind: "create", checkpointId: "B", contentDigest: checkpoint(f, "B"), parents: ["A"] });
  store.add({ kind: "create", checkpointId: "C", contentDigest: checkpoint(f, "C"), parents: ["A"] });
  store.add({ kind: "create", checkpointId: "D", contentDigest: checkpoint(f, "D"), parents: ["B", "C"] });
  return store;
}

void test("lineage: ancestors, descendants, parents and path are correct on a diamond", (t) => {
  const store = diamond(fixture(t));
  assert.deepEqual(store.parents("D"), ["B", "C"]);
  assert.deepEqual(store.parents("A"), []);
  assert.deepEqual(store.ancestors("D"), ["A", "B", "C"]);
  assert.deepEqual(store.ancestors("B"), ["A"]);
  assert.deepEqual(store.ancestors("A"), []);
  assert.deepEqual(store.descendants("A"), ["B", "C", "D"]);
  assert.deepEqual(store.descendants("C"), ["D"]);
  assert.deepEqual(store.descendants("D"), []);
  // Two shortest paths exist; the one through the earliest child is the answer, and it is stable.
  assert.deepEqual(store.path("A", "D"), ["A", "B", "D"]);
  assert.deepEqual(store.path("C", "D"), ["C", "D"]);
  assert.deepEqual(store.path("A", "A"), ["A"]);
  // Siblings and the wrong direction are not on a path.
  assert.equal(store.path("B", "C"), undefined);
  assert.equal(store.path("D", "A"), undefined);
  // An id that is not in the graph is refused, not answered as empty.
  assert.throws(() => store.ancestors("ghost"), codeIs("SCHEMA_INVALID"));
  assert.throws(() => store.path("A", "ghost"), codeIs("SCHEMA_INVALID"));
  assert.equal(store.verify().ok, true);
});

void test("lineage: a node without explicit parents is a child of the head, and the first is a root", (t) => {
  const f = fixture(t);
  const store = storeOf(f);
  const first = store.add({ kind: "create", checkpointId: "one", contentDigest: checkpoint(f, "one") }).node;
  const second = store.add({ kind: "create", checkpointId: "two", contentDigest: checkpoint(f, "two") }).node;
  assert.deepEqual(first.parents, []);
  assert.deepEqual(second.parents, [first.id]);
  assert.equal(second.prev, first.hash);
  assert.equal(first.prev, ZERO);
  assert.deepEqual([first.seq, second.seq], [1, 2]);
  assert.equal(store.head()?.id, "two");
});

void test("lineage: a record's hash is reproducible from the record alone, and the file is canonical JSON lines", (t) => {
  const f = fixture(t);
  const store = storeOf(f);
  store.add({ kind: "boundary", checkpointId: "bnd", contentDigest: checkpoint(f, "bnd"), phase: "plan", label: "end" });
  const text = readFileSync(f.file, "utf8");
  assert.ok(text.endsWith("\n"));
  const record = JSON.parse(text.trimEnd()) as Record<string, unknown>;
  const { hash, ...rest } = record;
  assert.equal(sealed(rest), `${canonical(record)}\n`);
  assert.equal(hash, hashOfLine(text));
  assert.equal(text, `${canonical(record)}\n`);
  assert.equal(readdirSync(f.sessionDir).filter((name) => name.startsWith(".lineage.tmp-")).length, 0);
});

void test("lineage: a checkpoint id created again gets a newer node and only the newest is checked against the disk", (t) => {
  const f = fixture(t);
  const store = storeOf(f);
  store.add({ kind: "create", checkpointId: "x", contentDigest: checkpoint(f, "x", "first") });
  // The checkpoint is evicted and created again with other content.
  const second = store.add({ kind: "create", checkpointId: "x", contentDigest: checkpoint(f, "x", "second") }).node;
  assert.equal(second.id, "x:2");
  assert.equal(store.nodeOfCheckpoint("x")?.id, "x:2");
  assert.equal(store.verify().ok, true, "the older node's digest no longer matches the disk, and must not count");
});

void test("lineage: verify reports a manifest changed on disk, and an evicted checkpoint is unavailable, not a failure", (t) => {
  const f = fixture(t);
  const store = diamond(f);
  assert.deepEqual(store.verify().issues, []);
  checkpoint(f, "B", "tampered");
  rmSync(checkpointDirOf(f.state, SESSION, "C"), { recursive: true });
  const result = store.verify();
  assert.equal(result.ok, false);
  assert.deepEqual(result.issues, [{ kind: "digest-mismatch", seq: 2, id: "B" }]);
  assert.deepEqual(result.unavailable, ["C"]);
  assert.equal(result.records, 4);
});

void test("lineage: an edited record, a deleted record and an inserted record are each detected", (t) => {
  const f = fixture(t);
  const store = diamond(f);
  const original = readFileSync(f.file, "utf8");
  const lines = original.trimEnd().split("\n");

  // Edited: a digest changed inside record 2, the line otherwise untouched.
  const edited = [...lines];
  edited[1] = (edited[1] ?? "").replace(/"contentDigest":"[0-9a-f]/, (m) => `${m.slice(0, -1)}${m.endsWith("0") ? "1" : "0"}`);
  writeFileSync(f.file, `${edited.join("\n")}\n`);
  assert.ok(kinds(store).includes("bad-hash"));

  // Deleted: record 2 removed, so record 3 no longer follows the line before it.
  writeFileSync(f.file, `${[lines[0], lines[2], lines[3]].join("\n")}\n`);
  const afterDelete = kinds(store);
  assert.ok(afterDelete.includes("broken-chain"));
  assert.ok(afterDelete.includes("bad-sequence"));

  // Reordered: records 2 and 3 swapped.
  writeFileSync(f.file, `${[lines[0], lines[2], lines[1], lines[3]].join("\n")}\n`);
  assert.ok(kinds(store).includes("broken-chain"));

  // Inserted: a foreign line between 1 and 2.
  const foreign = sealed(body(2, hashOfLine(lines[0] ?? ""), "foreign", ["A"], "a".repeat(64)));
  writeFileSync(f.file, `${[lines[0], foreign.trimEnd(), lines[1], lines[2], lines[3]].join("\n")}\n`);
  assert.equal(store.verify().ok, false);

  // The original text still verifies, so each failure above was the edit.
  writeFileSync(f.file, original);
  assert.equal(store.verify().ok, true);
});

void test("lineage: a torn last line and a line that is not a record are malformed", (t) => {
  const f = fixture(t);
  const store = diamond(f);
  const text = readFileSync(f.file, "utf8");
  writeFileSync(f.file, text.trimEnd());
  assert.ok(kinds(store).includes("malformed"), "a file that does not end in a newline lost its tail");
  writeFileSync(f.file, `${text}not json\n`);
  assert.ok(kinds(store).includes("malformed"));
  writeFileSync(f.file, `${text}${JSON.stringify({ schema: 1 })}\n`);
  assert.ok(kinds(store).includes("malformed"));
  // An unknown key is not ignored: it would be a field the hash does not cover.
  const first = JSON.parse(text.split("\n")[0] ?? "") as Record<string, unknown>;
  writeFileSync(f.file, `${JSON.stringify({ ...first, extra: 1 })}\n`);
  assert.ok(kinds(store).includes("malformed"));
});

void test("lineage: a cycle with valid hashes is detected", (t) => {
  const f = fixture(t);
  const store = storeOf(f);
  const a = sealed(body(1, ZERO, "A", ["B"], "a".repeat(64)));
  const b = sealed(body(2, hashOfLine(a), "B", ["A"], "b".repeat(64)));
  writeFileSync(f.file, a + b);
  const result = store.verify();
  assert.equal(result.ok, false);
  const found = result.issues.map((issue) => issue.kind);
  assert.ok(found.includes("cycle"));
  assert.ok(found.includes("forward-parent"));
  assert.ok(!found.includes("bad-hash") && !found.includes("broken-chain"), "the chain itself is intact");
  assert.throws(() => store.graph(), codeIs("SCHEMA_INVALID"));
  // A node whose parent is itself is a cycle too.
  writeFileSync(f.file, sealed(body(1, ZERO, "S", ["S"], "a".repeat(64))));
  assert.ok(kinds(store).includes("cycle"));
});

void test("lineage: a dangling parent and a duplicate id with valid hashes are detected", (t) => {
  const f = fixture(t);
  const store = storeOf(f);
  writeFileSync(f.file, sealed(body(1, ZERO, "A", ["ghost"], "a".repeat(64))));
  assert.deepEqual(store.verify().issues, [{ kind: "dangling-parent", seq: 1, id: "A", detail: "ghost" }]);
  const first = sealed(body(1, ZERO, "A", [], "a".repeat(64)));
  writeFileSync(f.file, first + sealed(body(2, hashOfLine(first), "A", [], "b".repeat(64))));
  assert.deepEqual(kinds(store), ["duplicate-id"]);
});

void test("lineage: a pinned head detects a truncated tail that still chains", (t) => {
  const f = fixture(t);
  const store = diamond(f);
  const pinned = store.verify().head;
  assert.match(pinned ?? "", /^[0-9a-f]{64}$/);
  const lines = readFileSync(f.file, "utf8").trimEnd().split("\n");
  writeFileSync(f.file, `${lines.slice(0, 2).join("\n")}\n`);
  // A shorter prefix is a valid chain on its own, but the audit chain anchored the node that was cut off (record 4).
  assert.deepEqual(store.verify().issues, [{ kind: "anchor-mismatch", seq: 4 }]);
  const pinnedResult = store.verify({ expectedHead: pinned ?? "" });
  assert.equal(pinnedResult.ok, false);
  assert.deepEqual(pinnedResult.issues, [{ kind: "anchor-mismatch", seq: 4 }, { kind: "head-mismatch" }]);
  // An empty lineage pins to the zero hash.
  const empty = fixture(t);
  assert.equal(storeOf(empty).verify({ expectedHead: ZERO }).ok, true);
  assert.equal(storeOf(empty).verify({ expectedHead: pinned ?? "" }).ok, false);
});

void test("lineage: a write that fails part way leaves the file as it was, no node and no temporary file", (t) => {
  const f = fixture(t);
  const good = storeOf(f);
  good.add({ kind: "create", checkpointId: "A", contentDigest: checkpoint(f, "A") });
  const before = readFileSync(f.file, "utf8");
  const real = (path: string, content: string): void => {
    writeFileSync(path, content, { flag: "wx" });
  };
  const tornWrite: LineageIo = {
    writeNew(path, content) {
      real(path, content.slice(0, Math.floor(content.length / 2)));
      throw new Error("disk full");
    },
    rename: () => {
      assert.fail("a torn write must never be published");
    },
  };
  const failedRename: LineageIo = {
    writeNew: real,
    rename() {
      throw new Error("rename refused");
    },
  };
  for (const io of [tornWrite, failedRename]) {
    const failing = storeOf(f, io);
    assert.throws(
      () => failing.add({ kind: "create", checkpointId: "B", contentDigest: checkpoint(f, "B") }),
      codeIs("WRITE_NOT_ATOMIC"),
    );
    assert.equal(readFileSync(f.file, "utf8"), before);
    assert.deepEqual(readdirSync(f.sessionDir).filter((name) => name.startsWith(".lineage.tmp-")), []);
    assert.equal(failing.verify().ok, true);
    // The session lock was released: the next write goes through.
  }
  assert.equal(good.add({ kind: "create", checkpointId: "B", contentDigest: checkpoint(f, "B") }).node.seq, 2);
});

void test("lineage: add refuses a lineage that does not verify and changes nothing", (t) => {
  const f = fixture(t);
  const store = diamond(f);
  const lines = readFileSync(f.file, "utf8").trimEnd().split("\n");
  const damaged = `${[lines[0], lines[2]].join("\n")}\n`;
  writeFileSync(f.file, damaged);
  assert.throws(() => store.add({ kind: "create", checkpointId: "E", contentDigest: checkpoint(f, "E") }), codeIs("SCHEMA_INVALID"));
  assert.equal(readFileSync(f.file, "utf8"), damaged);
  assert.throws(() => store.list(), codeIs("SCHEMA_INVALID"));
});

void test("lineage: add refuses bad input before it writes", (t) => {
  const f = fixture(t);
  const store = storeOf(f);
  const digest = checkpoint(f, "A");
  const bad = [
    { kind: "create" as const, checkpointId: "../x", contentDigest: digest },
    { kind: "create" as const, checkpointId: "A", contentDigest: "short" },
    { kind: "create" as const, checkpointId: "A", contentDigest: digest, parents: ["ghost"] },
    { kind: "create" as const, checkpointId: "A", contentDigest: digest, parents: ["A", "A"] },
    { kind: "boundary" as const, checkpointId: "A", contentDigest: digest, phase: "has space" },
    { kind: "boundary" as const, checkpointId: "A", contentDigest: digest, receiptDigest: "xyz" },
  ];
  for (const input of bad) {
    assert.throws(() => store.add(input), codeIs("SCHEMA_INVALID"));
  }
  assert.throws(() => readFileSync(f.file), /ENOENT/, "nothing was written");
});

void test("lineage: a write is refused while another operation holds the session lock", (t) => {
  const f = fixture(t);
  const store = storeOf(f);
  const lock = acquireSessionLock(f.sessionDir);
  assert.throws(() => store.add({ kind: "create", checkpointId: "A", contentDigest: checkpoint(f, "A") }), codeIs("LOCK_CONFLICT"));
  assert.equal(releaseSessionLock(lock).ok, true);
  assert.equal(store.add({ kind: "create", checkpointId: "A", contentDigest: checkpoint(f, "A") }).node.seq, 1);
});

void test("lineage: a symlinked lineage file is refused, not followed", (t) => {
  const f = fixture(t);
  const outside = join(f.state, "outside.jsonl");
  writeFileSync(outside, "");
  symlinkSync(outside, f.file);
  assert.throws(() => storeOf(f).list(), codeIs("SCHEMA_INVALID"));
});

void test("lineage: findBoundary answers by phase and label, and the latest wins", (t) => {
  const f = fixture(t);
  const store = storeOf(f);
  store.add({ kind: "boundary", checkpointId: "b1", contentDigest: checkpoint(f, "b1"), phase: "plan" });
  store.add({ kind: "boundary", checkpointId: "b2", contentDigest: checkpoint(f, "b2"), phase: "plan", label: "end" });
  assert.equal(store.findBoundary("plan", undefined, undefined)?.id, "b1");
  assert.equal(store.findBoundary("plan", "end", undefined)?.id, "b2");
  assert.equal(store.findBoundary("build", undefined, undefined), undefined);
});
