import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAnchorRecord, splitAuditLines } from "../../src/audit/anchor.js";
import { sha256Hex, verifyAuditFile } from "../../src/audit/chain.js";
import { auditFileOf, readAuditFence, writeAuditFence } from "../../src/audit/fence.js";
import { appendAudit } from "../../src/audit/log.js";
import { createAuditRepairer } from "../../src/daemon/dataplane-audit.js";
import { createLogger } from "../../src/observe/logger.js";
import { fakeDataplane, type FakeDataplane } from "../support/fake-dataplane.js";

void test("a damaged chain is fenced until an operator reseals it with the proposed root, then appends verify again", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "realm-audit-"));
  t.after(() => { rmSync(stateDir, { recursive: true, force: true }); });
  const line = { sessionId: "s1", tool: "read", outcome: "ok" } as const;
  appendAudit(stateDir, line);
  appendAudit(stateDir, line);
  const file = auditFileOf(stateDir, "s1");
  appendFileSync(file, `${JSON.stringify({ seq: 9, prev: "f".repeat(64), tool: "read" })}\n`);
  const damaged = readFileSync(file, "utf8");

  const fake = fakeDataplane({
    create: (_feature, input) => ({ key: "case", state: "detected", data: input }),
    act: (record) => ({ ...record, state: "adjudicating" }),
  });
  const repairer = createAuditRepairer({ stateDir, client: fake.client, logger: createLogger({ sink: { write: () => true }, level: "error", now: () => new Date() }), now: () => new Date(0) });
  await repairer.detect({ sessionId: "s1", workspaceRoot: "/work/p" });
  assert.throws(() => { appendAudit(stateDir, line); });
  assert.equal(readFileSync(file, "utf8"), damaged);

  await repairer.advanceFenced();
  await repairer.advanceFenced();
  const prepared = fake.emitted.filter((event) => event.payload["action"] === "realm.audit.prepared");
  assert.equal(prepared.length, 1);
  assert.equal(prepared[0]?.payload["gapToSeq"], 9);
  assert.equal(readFileSync(file, "utf8"), damaged);

  const stored = fake.records.get("case");
  assert.ok(stored);
  fake.records.set("case", { ...stored, state: "resealed", data: { ...stored.data, newSegmentRoot: prepared[0].payload["newSegmentRoot"] } });
  await repairer.advanceFenced();
  appendAudit(stateDir, line);
  const check = verifyAuditFile(file);
  assert.equal(check.ok, true);
  assert.equal(check.head?.seq, 4);
});

const silent = () => createLogger({ sink: { write: () => true }, level: "error", now: () => new Date() });
const entry = { sessionId: "s1", tool: "read", outcome: "ok" } as const;

function damaged(stateDir: string): string {
  appendAudit(stateDir, entry);
  const file = auditFileOf(stateDir, "s1");
  appendFileSync(file, `${JSON.stringify({ seq: 9, prev: "f".repeat(64), tool: "read" })}\n`);
  return file;
}

void test("Given a crash after quarantine, When restarted, Then no new entry is appended to the damaged segment.", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "realm-audit-"));
  t.after(() => { rmSync(stateDir, { recursive: true, force: true }); });
  const file = damaged(stateDir);
  const fake = fakeDataplane({
    create: (_feature, input) => ({ key: "case", state: "detected", data: input }),
    act: (record) => ({ ...record, state: "quarantined" }),
  });
  const deps = { stateDir, client: fake.client, logger: silent(), now: () => new Date(0) };
  await createAuditRepairer(deps).detect({ sessionId: "s1", workspaceRoot: "/work/p" });
  const before = readFileSync(file, "utf8");

  const restarted = createAuditRepairer(deps);
  await restarted.detect({ sessionId: "s1", workspaceRoot: "/work/p" });
  await restarted.advanceFenced();
  assert.throws(() => { appendAudit(stateDir, entry); });
  assert.equal(readFileSync(file, "utf8"), before);
});

void test("an unreadable chain resealed by an operator gets a genesis segment", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "realm-audit-"));
  t.after(() => { rmSync(stateDir, { recursive: true, force: true }); });
  appendAudit(stateDir, entry);
  const file = auditFileOf(stateDir, "s1");
  writeAuditFence(stateDir, "s1", { projectId: "p", symptom: "unreadable", lastGoodSeq: 0, headDigest: "0".repeat(64), gapToSeq: 0, at: new Date(0).toISOString() });
  const fake = fakeDataplane({
    create: (_feature, input) => ({ key: "case", state: "detected", data: input }),
    act: (record) => ({ ...record, state: "adjudicating" }),
  });
  const repairer = createAuditRepairer({ stateDir, client: fake.client, logger: silent(), now: () => new Date(0) });
  await repairer.advanceFenced();
  const root = fake.emitted.find((event) => event.payload["action"] === "realm.audit.prepared")?.payload["newSegmentRoot"];
  const stored = fake.records.get("case");
  assert.ok(stored);
  fake.records.set("case", { ...stored, state: "resealed", data: { ...stored.data, newSegmentRoot: root } });
  await repairer.advanceFenced();
  appendAudit(stateDir, entry);
  const check = verifyAuditFile(file);
  assert.equal(check.ok, true);
  assert.equal(check.head?.seq, 2);
});

// Marks the session's current audit file as published on chain.
function anchor(stateDir: string, receiptId: string): void {
  const lines = splitAuditLines(readFileSync(auditFileOf(stateDir, "s1")));
  const record = buildAnchorRecord({ sessionId: "s1", lines, createdAt: new Date(0) });
  const at = new Date(0).toISOString();
  mkdirSync(join(stateDir, "ledger"), { recursive: true });
  appendFileSync(
    join(stateDir, "ledger", "s1.anchors.jsonl"),
    `${JSON.stringify({ kind: "created", receiptId, at, jobKind: "audit", record })}\n${JSON.stringify({ kind: "anchored", receiptId, at, signature: "sig" })}\n`,
  );
}

function anchored(t: TestContext): { stateDir: string; file: string; fake: FakeDataplane; repairer: ReturnType<typeof createAuditRepairer>; warnings: string[] } {
  const stateDir = mkdtempSync(join(tmpdir(), "realm-audit-"));
  t.after(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });
  appendAudit(stateDir, entry);
  appendAudit(stateDir, entry);
  appendAudit(stateDir, entry);
  anchor(stateDir, "r1");
  const fake = fakeDataplane({
    create: (_feature, input) => ({ key: "case", state: "detected", data: input }),
    act: (record) => ({ ...record, state: "adjudicating" }),
  });
  const warnings: string[] = [];
  const logger = createLogger({
    sink: {
      write: (line: string) => {
        warnings.push(line);
        return true;
      },
    },
    level: "warn",
    now: () => new Date(0),
  });
  return { stateDir, file: auditFileOf(stateDir, "s1"), fake, warnings, repairer: createAuditRepairer({ stateDir, client: fake.client, logger, now: () => new Date(0) }) };
}

const session = { sessionId: "s1", workspaceRoot: "/work/p" };
const reports = (fake: FakeDataplane): Record<string, unknown>[] => fake.emitted.filter((event) => event.payload["action"] === "realm.audit.anchored").map((event) => event.payload);

void test("a published anchor the local chain still proves is reported once, at the anchored line", async (t) => {
  const { stateDir, file, fake, repairer } = anchored(t);
  const last = splitAuditLines(readFileSync(file))[2];
  assert.ok(last);
  await repairer.detect(session);
  appendAudit(stateDir, entry);
  await repairer.detect(session);
  await repairer.detect(session);
  assert.deepEqual(
    reports(fake).map((sent) => [sent["throughSeq"], sent["root"], sent["anchorLineCount"]]),
    [[3, sha256Hex(last), 3]],
  );
  assert.equal(readAuditFence(stateDir, "s1"), undefined);
});

void test("a log shorter than its anchor is fenced as truncated even though what is left still verifies", async (t) => {
  const { stateDir, file, repairer } = anchored(t);
  const lines = readFileSync(file, "utf8").split("\n");
  writeFileSync(file, `${lines.slice(0, 2).join("\n")}\n`);
  await repairer.detect(session);
  const fence = readAuditFence(stateDir, "s1");
  assert.equal(fence?.symptom, "truncated");
  assert.equal(fence.lastGoodSeq, 2);
});

void test("a rewritten log that contradicts its anchor is fenced as broken", async (t) => {
  const { stateDir, file, fake, repairer } = anchored(t);
  rmSync(file);
  for (let index = 0; index < 3; index += 1) {
    appendAudit(stateDir, { ...entry, tool: "write" });
  }
  await repairer.detect(session);
  assert.equal(readAuditFence(stateDir, "s1")?.symptom, "broken");
  assert.equal(reports(fake)[0]?.["throughSeq"], 3);
});

void test("an unreadable log is fenced, and what was anchored is still reported", async (t) => {
  const { stateDir, file, fake, repairer } = anchored(t);
  rmSync(file);
  mkdirSync(file);
  await repairer.detect(session);
  assert.equal(readAuditFence(stateDir, "s1")?.symptom, "unreadable");
  assert.equal(reports(fake)[0]?.["throughSeq"], 3);
});

void test("an anchor substrate could not be told about is reported again, and no segment is proposed before it", async (t) => {
  const { stateDir, file, fake, repairer, warnings } = anchored(t);
  const emit = fake.client.emit.bind(fake.client);
  let down = true;
  fake.client.emit = (...args) => (down ? Promise.reject(new Error("substrate down")) : emit(...args));
  anchor(stateDir, "r2");
  const lines = readFileSync(file, "utf8").split("\n");
  writeFileSync(file, `${lines.slice(0, 2).join("\n")}\n`);
  await assert.rejects(repairer.detect(session), /substrate down/);
  assert.equal(readAuditFence(stateDir, "s1")?.symptom, "truncated");
  await repairer.advanceFenced();
  assert.equal(fake.records.size, 0);
  assert.ok(warnings.some((line) => line.includes("dataplane.audit_repair_failed")));
  down = false;
  await repairer.advanceFenced();
  assert.equal(reports(fake).length, 2);
  assert.equal(fake.records.size, 1);
});

void test("a refused case, a vanished record and a reseal with another root all stay fenced", async (t) => {
  const { stateDir, file, fake, repairer, warnings } = anchored(t);
  appendFileSync(file, `${JSON.stringify({ seq: 9, prev: "f".repeat(64), tool: "read" })}\n`);
  const damagedBytes = readFileSync(file, "utf8");
  await repairer.detect(session);
  await repairer.advanceFenced();
  const stored = fake.records.get("case");
  assert.ok(stored);

  fake.records.delete("case");
  await repairer.advanceFenced();
  fake.records.set("case", { ...stored, state: "refused" });
  await repairer.advanceFenced();
  fake.records.set("case", { ...stored, state: "resealed", data: { ...stored.data, newSegmentRoot: "0".repeat(64) } });
  await repairer.advanceFenced();
  assert.ok(warnings.some((line) => line.includes("dataplane.audit_reseal_mismatch")));
  // A session already fenced is not judged again.
  await repairer.detect(session);
  assert.equal(readFileSync(file, "utf8"), damagedBytes);
  assert.notEqual(readAuditFence(stateDir, "s1"), undefined);
});

void test("a session with no audit file yet is neither reported nor fenced", async (t) => {
  const { stateDir, fake, repairer } = anchored(t);
  await repairer.detect({ sessionId: "s2", workspaceRoot: "/work/q" });
  await repairer.advanceFenced();
  assert.deepEqual(fake.emitted, []);
  assert.equal(readAuditFence(stateDir, "s2"), undefined);
});
