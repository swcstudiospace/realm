import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionRecord } from "../../src/contract/validate.js";
import { RealmError } from "../../src/core/errors.js";
import { recordFileName } from "../../src/session/paths.js";
import { sha256Hex } from "../../src/fs/atomic-write.js";
import { SessionStore } from "../../src/session/store.js";
import { spyOnFsync } from "../support/fsync-spy.js";

// The frozen D-14 field set, pinned as literals.
const FROZEN_FIELDS = [
  "containerId",
  "controlSocketPath",
  "realmId",
  "sessionId",
  "state",
  "workspaceRoot",
];

const REALM_ID = "7b1c2d3e-4f50-4a61-8b72-9c83d4e5f601";

function fixture(t: TestContext): { store: SessionStore; stateDir: string; sessionsDir: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-store-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const stateDir = join(base, "state");
  return { store: new SessionStore(stateDir), stateDir, sessionsDir: join(stateDir, "sessions") };
}

function recordFor(stateDir: string, sessionId: string): SessionRecord {
  return {
    realmId: REALM_ID,
    sessionId,
    workspaceRoot: "/srv/workspace",
    state: "connecting",
    controlSocketPath: join(stateDir, "run", "control.sock"),
    containerId: null,
  };
}

function assertRejectsWith(action: () => unknown, code: string): void {
  assert.throws(action, (error: unknown) => error instanceof RealmError && error.code === code);
}

void test("a first save writes exactly the frozen fields, with containerId null when none is given (RT-07, D-14)", (t) => {
  const { store, stateDir, sessionsDir } = fixture(t);
  const withoutContainer: SessionRecord = {
    realmId: REALM_ID,
    sessionId: "session-1",
    workspaceRoot: "/srv/workspace",
    state: "connecting",
    controlSocketPath: join(stateDir, "run", "control.sock"),
  };
  store.save(withoutContainer, null);

  const parsed = JSON.parse(readFileSync(join(sessionsDir, "session-1.json"), "utf8")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed).sort(), FROZEN_FIELDS);
  assert.equal(parsed["containerId"], null);
  assert.equal(parsed["controlSocketPath"], join(stateDir, "run", "control.sock"));
});

void test("the sessions directory is created with mode 0700 and the record file with mode 0600 (D-37)", (t) => {
  const { store, stateDir, sessionsDir } = fixture(t);
  store.save(recordFor(stateDir, "session-1"), null);
  assert.equal(statSync(sessionsDir).mode & 0o777, 0o700);
  assert.equal(statSync(join(sessionsDir, "session-1.json")).mode & 0o777, 0o600);
});

void test("a record carrying an extra token-shaped field is refused, the value is not echoed, and nothing is written (D-14, AUD-02)", (t) => {
  const { store, stateDir } = fixture(t);
  const leaky = { ...recordFor(stateDir, "session-1"), token: "sk-test-0123456789abcdefghijkl" };
  assert.throws(
    () => { store.save(leaky, null); },
    (error: unknown) =>
      error instanceof RealmError &&
      error.code === "SCHEMA_INVALID" &&
      !error.message.includes("sk-test"),
  );
  assert.equal(store.load("session-1"), null);
});

void test("an update replaces the record atomically and leaves no temporary file behind (FS-05, D-37)", (t) => {
  const { store, stateDir, sessionsDir } = fixture(t);
  store.save(recordFor(stateDir, "session-1"), null);
  const updated: SessionRecord = {
    ...recordFor(stateDir, "session-1"),
    state: "active",
    containerId: "fake-container-1",
  };
  store.save(updated, store.loadWithHash("session-1").sha256);

  assert.deepEqual(store.load("session-1"), updated);
  assert.deepEqual(readdirSync(sessionsDir), ["session-1.json"]);
});

void test("a stale save based on an older load fails LOCK_CONFLICT and leaves the first writer intact (SPE-47105)", (t) => {
  const { store, stateDir, sessionsDir } = fixture(t);
  store.save(recordFor(stateDir, "session-1"), null);

  const absent = store.loadWithHash("never-saved");
  assert.equal(absent.record, null);
  assert.equal(absent.sha256, null);

  const first = store.loadWithHash("session-1");
  const second = store.loadWithHash("session-1");
  const firstRecord = first.record;
  const secondRecord = second.record;
  assert.ok(firstRecord);
  assert.ok(secondRecord);
  assert.equal(second.sha256, first.sha256);
  // The paired hash names the exact stored bytes the record was read from.
  assert.equal(first.sha256, sha256Hex(readFileSync(join(sessionsDir, "session-1.json"), "utf8")));

  const firstWriter: SessionRecord = { ...firstRecord, state: "active", containerId: "fake-container-1" };
  store.save(firstWriter, first.sha256);

  const secondWriter: SessionRecord = { ...secondRecord, state: "error", containerId: "fake-container-2" };
  assertRejectsWith(() => { store.save(secondWriter, second.sha256); }, "LOCK_CONFLICT");
  // Expecting no record conflicts with the existing one the same way.
  assertRejectsWith(() => { store.save(secondWriter, null); }, "LOCK_CONFLICT");
  assert.deepEqual(store.load("session-1"), firstWriter);
  assert.deepEqual(readdirSync(sessionsDir), ["session-1.json"]);
});

void test("load returns the stored record and null for a session with no record (D-37)", (t) => {
  const { store, stateDir } = fixture(t);
  assert.equal(store.load("never-saved"), null);
  const record = recordFor(stateDir, "session-1");
  store.save(record, null);
  assert.deepEqual(store.load("session-1"), record);
});

void test("delete removes the record, and deleting an absent session is a no-op (D-37)", (t) => {
  const { store, stateDir } = fixture(t);
  store.save(recordFor(stateDir, "session-1"), null);
  store.delete("session-1");
  assert.equal(store.load("session-1"), null);
  store.delete("session-1");
  store.delete("never-saved");
});

void test("CRASH-03: delete of an existing record fsyncs the sessions directory after the unlink", (t) => {
  const { store, stateDir, sessionsDir } = fixture(t);
  store.save(recordFor(stateDir, "session-1"), null);
  const recordPath = join(sessionsDir, recordFileName("session-1"));
  assert.equal(existsSync(recordPath), true);
  const absentAtFsync: boolean[] = [];
  const spy = spyOnFsync(t, undefined, () => {
    absentAtFsync.push(!existsSync(recordPath));
  });
  store.delete("session-1");
  assert.equal(store.load("session-1"), null);
  assert.deepEqual(absentAtFsync, [true]);
  assert.deepEqual(spy.calls, [true]);
});

void test("CRASH-03: delete of an absent record throws nothing, with and without a sessions directory", (t) => {
  const { store, stateDir, sessionsDir } = fixture(t);
  const spy = spyOnFsync(t);
  store.delete("never-saved");
  assert.equal(existsSync(sessionsDir), false, "no sessions directory is created");
  assert.deepEqual(spy.calls, [], "an absent sessions directory is not synced");
  store.save(recordFor(stateDir, "session-1"), null);
  store.delete("never-saved");
  assert.deepEqual(store.list(), ["session-1"]);
  assert.deepEqual(store.load("session-1"), recordFor(stateDir, "session-1"));
});

void test("CRASH-03: a failing directory fsync on delete is a RealmError WRITE_NOT_ATOMIC", (t) => {
  const { store, stateDir } = fixture(t);
  store.save(recordFor(stateDir, "session-1"), null);
  spyOnFsync(t, new Error("fsync refused"));
  assertRejectsWith(() => { store.delete("session-1"); }, "WRITE_NOT_ATOMIC");
});

void test("a record file whose stored state is degraded, removed in Phase 28, fails load with SCHEMA_INVALID and is still listed", (t) => {
  const { store, stateDir, sessionsDir } = fixture(t);
  store.save(recordFor(stateDir, "session-1"), null);
  const recordPath = join(sessionsDir, recordFileName("session-1"));
  const stored = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>;
  writeFileSync(recordPath, JSON.stringify({ ...stored, state: "degraded" }));
  assertRejectsWith(() => store.load("session-1"), "SCHEMA_INVALID");
  assert.deepEqual(store.list(), ["session-1"]);
});

void test("a session id that could leave the sessions directory is refused with SCHEMA_INVALID (D-37)", (t) => {
  const { store, stateDir } = fixture(t);
  assertRejectsWith(() => { store.save(recordFor(stateDir, "../escape"), null); }, "SCHEMA_INVALID");
  assertRejectsWith(() => store.load("../escape"), "SCHEMA_INVALID");
  assertRejectsWith(() => { store.delete("nested/id"); }, "SCHEMA_INVALID");
});

void test("RT-08: list() returns the sorted ids of record files and ignores names that do not match the record pattern (D-85)", (t) => {
  const { store, stateDir, sessionsDir } = fixture(t);
  store.save(recordFor(stateDir, "session-b"), null);
  store.save(recordFor(stateDir, "session-a"), null);
  writeFileSync(join(sessionsDir, "notes.txt"), "not a record");
  writeFileSync(join(sessionsDir, ".hidden.json"), "{}");
  writeFileSync(join(sessionsDir, "has space.json"), "{}");
  writeFileSync(join(sessionsDir, "a.b.json"), "{}");
  writeFileSync(join(sessionsDir, "session-c.json.bak"), "{}");
  mkdirSync(join(sessionsDir, "directory-record.json"));
  assert.deepEqual(store.list(), ["session-a", "session-b"]);
});

void test("RT-08: list() includes the id of a record whose contents are corrupt, so the record can still be deleted (D-85)", (t) => {
  const { store, sessionsDir } = fixture(t);
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(sessionsDir, "corrupt-1.json"), "{not json");
  assert.deepEqual(store.list(), ["corrupt-1"]);
  store.delete("corrupt-1");
  assert.deepEqual(store.list(), []);
});

void test("RT-08: list() on an absent sessions directory returns an empty array, not null (D-85)", (t) => {
  const { store, sessionsDir } = fixture(t);
  assert.equal(existsSync(sessionsDir), false);
  assert.deepEqual(store.list(), []);
});

void test("a bound record validates, serializes graphId after sessionId, and round-trips (R1)", (t) => {
  const { store, stateDir, sessionsDir } = fixture(t);
  const bound: SessionRecord = { ...recordFor(stateDir, "session-1"), graphId: "graph-1_A" };
  store.save(bound, null);

  const parsed = JSON.parse(readFileSync(join(sessionsDir, "session-1.json"), "utf8")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed), [
    "realmId",
    "sessionId",
    "graphId",
    "workspaceRoot",
    "state",
    "controlSocketPath",
    "containerId",
  ]);
  assert.equal(parsed["graphId"], "graph-1_A");
  assert.deepEqual(store.load("session-1"), bound);
});

void test("an invalid graphId is rejected with SCHEMA_INVALID and nothing is written (R1)", (t) => {
  const { store, stateDir, sessionsDir } = fixture(t);
  for (const graphId of ["", "bad id!", "x".repeat(129)]) {
    const bound: SessionRecord = { ...recordFor(stateDir, "session-1"), graphId };
    assertRejectsWith(() => { store.save(bound, null); }, "SCHEMA_INVALID");
  }
  assert.equal(existsSync(join(sessionsDir, "session-1.json")), false);
});

void test("a bound record validates, serializes tenancy after graphId, and round-trips (R3)", (t) => {
  const { store, stateDir, sessionsDir } = fixture(t);
  const bound: SessionRecord = {
    ...recordFor(stateDir, "session-1"),
    graphId: "graph-1_A",
    tenancy: { kind: "swarm-lane", work: { claimId: "claim-1", correlation: "corr-1" } },
  };
  store.save(bound, null);

  const parsed = JSON.parse(readFileSync(join(sessionsDir, "session-1.json"), "utf8")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed), [
    "realmId",
    "sessionId",
    "graphId",
    "tenancy",
    "workspaceRoot",
    "state",
    "controlSocketPath",
    "containerId",
  ]);
  assert.deepEqual(parsed["tenancy"], { kind: "swarm-lane", work: { claimId: "claim-1", correlation: "corr-1" } });
  assert.deepEqual(store.load("session-1"), bound);
});

void test("a record with tenancy but no graphId serializes tenancy after sessionId (R3)", (t) => {
  const { store, stateDir, sessionsDir } = fixture(t);
  const bound: SessionRecord = {
    ...recordFor(stateDir, "session-1"),
    tenancy: { kind: "autonogrammer-machine", work: { machineId: "machine-1" } },
  };
  store.save(bound, null);

  const parsed = JSON.parse(readFileSync(join(sessionsDir, "session-1.json"), "utf8")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed), [
    "realmId",
    "sessionId",
    "tenancy",
    "workspaceRoot",
    "state",
    "controlSocketPath",
    "containerId",
  ]);
  assert.deepEqual(store.load("session-1"), bound);
});

void test("an unbound record gains no tenancy key in its stored bytes (R3)", (t) => {
  const { store, stateDir, sessionsDir } = fixture(t);
  store.save(recordFor(stateDir, "session-1"), null);
  const text = readFileSync(join(sessionsDir, "session-1.json"), "utf8");
  assert.equal(text.includes("tenancy"), false);
});

void test("an invalid tenancy is rejected with SCHEMA_INVALID and nothing is written (R3)", (t) => {
  const { store, stateDir, sessionsDir } = fixture(t);
  const invalid: SessionRecord[] = [
    { ...recordFor(stateDir, "session-1"), tenancy: { kind: "lane" as never, work: { claimId: "claim-1" } } },
    { ...recordFor(stateDir, "session-1"), tenancy: { kind: "human", work: { claimId: "bad id!" } } },
    { ...recordFor(stateDir, "session-1"), tenancy: { kind: "human", work: { machineId: "x".repeat(129) } } },
    { ...recordFor(stateDir, "session-1"), tenancy: { kind: "human", work: { claimId: "a", planPhase: "b" } } },
    { ...recordFor(stateDir, "session-1"), tenancy: { kind: "human", work: { machineId: "m1", extra: "x" } as never } },
  ];
  for (const bound of invalid) {
    assertRejectsWith(() => { store.save(bound, null); }, "SCHEMA_INVALID");
  }
  assert.equal(existsSync(join(sessionsDir, "session-1.json")), false);
});
