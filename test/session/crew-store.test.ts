import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dissolvedRecord, newCrewRecord, type CrewMember, type CrewRecord } from "../../src/core/crew-contract.js";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import { CrewStore } from "../../src/session/crew-store.js";

const MEMBERS = (suffix: string): readonly CrewMember[] => [
  { order: 0, role: "plan", sessionId: `p${suffix}a`, workspaceRoot: `/work/${suffix}/plan` },
  { order: 1, role: "build", sessionId: `p${suffix}b`, workspaceRoot: `/work/${suffix}/build` },
];

function record(crewId: string, suffix: string): CrewRecord {
  return newCrewRecord({ crewId, createdAt: "2026-12-01T00:00:00.000Z", members: MEMBERS(suffix), firstToken: 1 });
}

function state(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-crew-store-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function codeOf(work: () => unknown): ErrorCode | undefined {
  try {
    work();
  } catch (error: unknown) {
    assert.ok(error instanceof RealmError, "a typed catalogue error");
    return error.code;
  }
  return undefined;
}

void test("E13: a record is written atomically into a private directory and read back as it was", (t) => {
  const dir = state(t);
  const store = new CrewStore(dir);
  assert.equal(store.read("crew-000000000001"), null, "a crew that was never created is absent, not an error");
  const first = record("crew-000000000001", "1");
  store.write(first, null);
  assert.deepEqual(store.read("crew-000000000001"), first);
  assert.equal(statSync(join(dir, "crews")).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, "crews", "crew-000000000001.crew.json")).mode & 0o777, 0o600);
  const next = dissolvedRecord(first, "2026-12-02T00:00:00.000Z");
  store.write(next, store.load("crew-000000000001").sha256);
  assert.deepEqual(store.read("crew-000000000001"), next, "a write replaces the record");
});

void test("E13: a record changed since it was loaded is not overwritten", (t) => {
  const store = new CrewStore(state(t));
  const first = record("crew-000000000001", "1");
  store.write(first, null);
  const stale = store.load("crew-000000000001").sha256;
  const dissolved = dissolvedRecord(first, "2026-12-02T00:00:00.000Z");
  store.write(dissolved, stale);
  assert.equal(codeOf(() => { store.write(first, stale); }), "WRITE_NOT_ATOMIC");
  assert.deepEqual(store.read("crew-000000000001"), dissolved);
});

void test("E13: only the members of an active crew are listed as taken, and each names its crew", (t) => {
  const store = new CrewStore(state(t));
  store.write(record("crew-000000000001", "1"), null);
  store.write(dissolvedRecord(record("crew-000000000002", "2"), "2026-12-02T00:00:00.000Z"), null);
  store.write(record("crew-000000000003", "3"), null);
  const taken = store.activeMembers();
  assert.deepEqual([...taken.keys()].sort(), ["p1a", "p1b", "p3a", "p3b"]);
  assert.equal(taken.get("p3b"), "crew-000000000003");
  assert.deepEqual(store.list().records.map((entry) => entry.crewId), ["crew-000000000001", "crew-000000000002", "crew-000000000003"]);
});

void test("E13: a record that is not a record is refused by read, named by list, and fails the membership question closed", (t) => {
  const dir = state(t);
  const store = new CrewStore(dir);
  store.write(record("crew-000000000001", "1"), null);
  const files: readonly [string, string][] = [
    ["crew-000000000002", "{ corrupt"],
    ["crew-000000000003", JSON.stringify({ ...record("crew-000000000003", "3"), extra: true })],
    ["crew-000000000004", JSON.stringify(record("crew-000000000001", "1"))],
  ];
  for (const [crewId, text] of files) {
    writeFileSync(join(dir, "crews", `${crewId}.crew.json`), text, { mode: 0o600 });
    assert.equal(codeOf(() => store.read(crewId)), "SCHEMA_INVALID", crewId);
  }
  assert.deepEqual(store.list().unreadable, ["crew-000000000002", "crew-000000000003", "crew-000000000004"]);
  assert.equal(codeOf(() => store.activeMembers()), "SCHEMA_INVALID", "a member that cannot be seen cannot be proven free");
  assert.equal(codeOf(() => store.read("not-a-crew")), "SCHEMA_INVALID");
});

void test("E13: a crew directory that is not a private real directory is refused, for read and write", (t) => {
  const dir = state(t);
  const store = new CrewStore(dir);
  store.write(record("crew-000000000001", "1"), null);
  chmodSync(join(dir, "crews"), 0o755);
  assert.equal(codeOf(() => store.read("crew-000000000001")), "SCHEMA_INVALID");
  assert.equal(codeOf(() => store.list()), "SCHEMA_INVALID");
  assert.equal(codeOf(() => { store.write(record("crew-000000000002", "2"), null); }), "SCHEMA_INVALID");
  chmodSync(join(dir, "crews"), 0o700);
  const other = state(t);
  mkdirSync(join(other, "real"), { mode: 0o700 });
  symlinkSync(join(other, "real"), join(other, "crews"));
  assert.equal(codeOf(() => new CrewStore(other).read("crew-000000000001")), "SCHEMA_INVALID", "a link is not the directory");
  assert.equal(readFileSync(join(dir, "crews", "crew-000000000001.crew.json"), "utf8").includes("crew-000000000001"), true);
});
