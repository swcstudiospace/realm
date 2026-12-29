import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyAuditFile } from "../../src/audit/chain.js";
import { auditFileOf, writeAuditFence } from "../../src/audit/fence.js";
import { appendAudit } from "../../src/audit/log.js";
import { createAuditRepairer } from "../../src/daemon/dataplane-audit.js";
import { createLogger } from "../../src/observe/logger.js";
import { fakeDataplane } from "../support/fake-dataplane.js";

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
