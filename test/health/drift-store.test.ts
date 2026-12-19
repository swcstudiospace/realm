import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listDriftReports, readDriftReport, writeDriftReport } from "../../src/health/drift-store.js";
import { driftReport, SESSION } from "../support/health-fixtures.js";

const driftDirOf = (stateDir: string): string => join(stateDir, "drift");

const scratch: string[] = [];
after(() => {
  for (const dir of scratch) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function stateDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-drift-store-")));
  scratch.push(dir);
  return dir;
}

void test("a report written is read back identical, in a private file under a private directory", () => {
  const dir = stateDir();
  const report = driftReport({ imageDigest: "sha256:other" });
  writeDriftReport(dir, report);
  const reading = readDriftReport(dir, SESSION);
  assert.equal(reading.status, "present");
  assert.deepEqual(reading.status === "present" ? reading.report : undefined, report);
  assert.equal(statSync(driftDirOf(dir)).mode & 0o777, 0o700);
  assert.equal(statSync(join(driftDirOf(dir), `${SESSION}.json`)).mode & 0o777, 0o600);
});

void test("a newer report replaces the last one", () => {
  const dir = stateDir();
  writeDriftReport(dir, driftReport({ imageDigest: "sha256:other" }));
  const clean = driftReport();
  writeDriftReport(dir, clean);
  const reading = readDriftReport(dir, SESSION);
  assert.deepEqual(reading.status === "present" ? reading.report : undefined, clean);
});

void test("no file is absent, and an absent directory is absent too", () => {
  const dir = stateDir();
  assert.deepEqual(readDriftReport(dir, SESSION), { status: "absent" });
  mkdirSync(driftDirOf(dir), { recursive: true });
  assert.deepEqual(readDriftReport(dir, SESSION), { status: "absent" });
});

void test("a file that is not JSON, not a report, edited, or another session's report is unreadable, never a pass", () => {
  const dir = stateDir();
  mkdirSync(driftDirOf(dir), { recursive: true });
  const file = join(driftDirOf(dir), `${SESSION}.json`);
  writeFileSync(file, "not json");
  assert.deepEqual(readDriftReport(dir, SESSION), { status: "unreadable" });
  writeFileSync(file, JSON.stringify({ schema: 1 }));
  assert.deepEqual(readDriftReport(dir, SESSION), { status: "unreadable" });
  const clean = driftReport();
  writeFileSync(file, JSON.stringify({ ...clean, drifted: true }));
  assert.deepEqual(readDriftReport(dir, SESSION), { status: "unreadable" }, "an edited flag no longer agrees with its digest");
  writeFileSync(file, JSON.stringify(driftReport({}, "pother000000")));
  assert.deepEqual(readDriftReport(dir, SESSION), { status: "unreadable" }, "a copy of another session's report is not this session's");
});

void test("an id outside the safe set is SCHEMA_INVALID on read and on write", () => {
  const dir = stateDir();
  assert.throws(() => readDriftReport(dir, "../escape"), { code: "SCHEMA_INVALID" });
  assert.throws(() => writeDriftReport(dir, driftReport({}, "../escape")), { code: "SCHEMA_INVALID" });
});

void test("listDriftReports lists every report by session id, each read on its own terms", () => {
  const dir = stateDir();
  assert.deepEqual(listDriftReports(dir), { status: "listed", entries: [] });
  writeDriftReport(dir, driftReport({}, "pbbbbbbbbbbbb"));
  writeDriftReport(dir, driftReport({ imageDigest: "sha256:other" }, "paaaaaaaaaaaa"));
  writeFileSync(join(driftDirOf(dir), "pcccccccccccc.json"), "garbage");
  writeFileSync(join(driftDirOf(dir), "notes.txt"), "ignored");
  const listed = listDriftReports(dir);
  assert.equal(listed.status, "listed");
  const entries = listed.status === "listed" ? listed.entries : [];
  assert.deepEqual(entries.map((entry) => [entry.sessionId, entry.reading.status]), [
    ["paaaaaaaaaaaa", "present"],
    ["pbbbbbbbbbbbb", "present"],
    ["pcccccccccccc", "unreadable"],
  ]);
});

void test("the persisted file is the report as one JSON line", () => {
  const dir = stateDir();
  const report = driftReport();
  writeDriftReport(dir, report);
  assert.equal(readFileSync(join(driftDirOf(dir), `${SESSION}.json`), "utf8"), `${JSON.stringify(report)}\n`);
});
