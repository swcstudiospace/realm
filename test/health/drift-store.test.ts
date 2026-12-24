import { after, test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listDriftReports, readDriftReport, removeDriftReport, writeDriftReport } from "../../src/health/drift-store.js";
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
  assert.deepEqual(reading.report, report);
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
  assert.throws(() => { writeDriftReport(dir, driftReport({}, "../escape")); }, { code: "SCHEMA_INVALID" });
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
  const entries = listed.entries;
  assert.deepEqual(entries.map((entry) => [entry.sessionId, entry.reading.status]), [
    ["paaaaaaaaaaaa", "present"],
    ["pbbbbbbbbbbbb", "present"],
    ["pcccccccccccc", "unreadable"],
  ]);
});

void test("the persisted file is the report and the daemon key's signature over its digest, as one JSON line", () => {
  const dir = stateDir();
  const report = driftReport();
  writeDriftReport(dir, report);
  const text = readFileSync(join(driftDirOf(dir), `${SESSION}.json`), "utf8");
  assert.ok(text.endsWith("\n"));
  assert.equal(text.indexOf("\n"), text.length - 1, "one line");
  const parsed: unknown = JSON.parse(text);
  assert.ok(typeof parsed === "object" && parsed !== null);
  assert.deepEqual(Reflect.get(parsed, "report"), report);
  const signature: unknown = Reflect.get(parsed, "signature");
  assert.ok(typeof signature === "string" && /^[0-9a-f]{128}$/.test(signature));
});

void test("FF-H-9: a report whose digest recomputes but that the daemon key did not sign is unreadable, never a pass", () => {
  const dir = stateDir();
  writeDriftReport(dir, driftReport({ imageDigest: "sha256:other" }));
  const file = join(driftDirOf(dir), `${SESSION}.json`);
  const forged = driftReport();
  assert.equal(forged.drifted, false);
  writeFileSync(file, `${JSON.stringify(forged)}\n`);
  assert.deepEqual(readDriftReport(dir, SESSION), { status: "unreadable" }, "a bare report carries no signature");
  writeFileSync(file, `${JSON.stringify({ report: forged, signature: "0".repeat(128) })}\n`);
  assert.deepEqual(readDriftReport(dir, SESSION), { status: "unreadable" }, "a signature that does not verify");
  const elsewhere = stateDir();
  writeDriftReport(elsewhere, forged);
  copyFileSync(join(driftDirOf(elsewhere), `${SESSION}.json`), file);
  assert.deepEqual(readDriftReport(dir, SESSION), { status: "unreadable" }, "another daemon's key signed it");
  writeFileSync(file, `${JSON.stringify({ report: forged, signature: "0".repeat(128), extra: true })}\n`);
  assert.deepEqual(readDriftReport(dir, SESSION), { status: "unreadable" }, "a member beyond the envelope");
});

void test("FF-H-9: with no daemon key in the state directory no report can be verified", () => {
  const signedHere = stateDir();
  writeDriftReport(signedHere, driftReport());
  const bare = stateDir();
  mkdirSync(driftDirOf(bare), { recursive: true });
  copyFileSync(join(driftDirOf(signedHere), `${SESSION}.json`), join(driftDirOf(bare), `${SESSION}.json`));
  assert.deepEqual(readDriftReport(bare, SESSION), { status: "unreadable" });
});

void test("FF-H-8: removing a report makes the session absent again, and removing an absent one is not an error", () => {
  const dir = stateDir();
  writeDriftReport(dir, driftReport());
  assert.equal(readDriftReport(dir, SESSION).status, "present");
  removeDriftReport(dir, SESSION);
  assert.deepEqual(readDriftReport(dir, SESSION), { status: "absent" });
  removeDriftReport(dir, SESSION);
  assert.throws(() => { removeDriftReport(dir, "../escape"); }, { code: "SCHEMA_INVALID" });
});
