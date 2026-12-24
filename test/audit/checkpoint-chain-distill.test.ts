// Distillation of the seventeen distilled tools into checkpoint records (heal pairs are not distilled; Phase 91 tools + Phase 92
// distillation): checkpoint_create/restore/list, rollback and edit pairs now enter the chain,
// and an edit's inner write pair is distilled exactly once (no double-count).

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendAudit, type AuditEntryInput } from "../../src/audit/log.js";
import {
  CheckpointLedger,
  distillCheckpointDraft,
  readCheckpointRecords,
  type AuditPairLine,
} from "../../src/audit/checkpoint-chain.js";

const SID = "s3-distill";
const AT = "2026-12-08T00:00:00.000Z";
const DIGEST = "a".repeat(64);

function pair(tool: string, extra: Partial<AuditPairLine> = {}): { admission: AuditPairLine; result: AuditPairLine } {
  const admission: AuditPairLine = {
    sessionId: SID,
    correlationId: `corr-${tool}`,
    tool,
    outcome: "ok",
    phase: "admission",
    seq: 1,
    at: AT,
    ...extra,
  };
  const result: AuditPairLine = { ...admission, phase: "result", seq: 2, ...extra };
  return { admission, result };
}

void test("checkpoint_create/restore/list, rollback and the knowledge pairs distil metadata-only", () => {
  for (const tool of ["checkpoint_create", "checkpoint_restore", "checkpoint_list", "rollback", "skills_list", "skills_read", "lessons_search", "lessons_read", "kb_search"]) {
    const { admission, result } = pair(tool);
    const draft = distillCheckpointDraft(admission, result);
    assert.ok(draft !== undefined, `${tool} distils`);
    assert.equal(draft.tool, tool);
    assert.equal(draft.auditSeq, 2);
    assert.equal(draft.sessionId, SID);
  }
});

void test("a run_code pair distils like exec, from its audit summary, and without one does not distil", () => {
  const { admission, result } = pair("run_code", { execSummary: { language: "python", codeBytes: 8, sha256: DIGEST } });
  const draft = distillCheckpointDraft(admission, result);
  assert.ok(draft !== undefined);
  assert.equal(draft.tool, "run_code");
  const other = pair("run_code", { execSummary: { language: "python", codeBytes: 8, sha256: "f".repeat(64) } });
  const otherDraft = distillCheckpointDraft(other.admission, other.result);
  assert.ok(otherDraft !== undefined);
  assert.notEqual(draft.call, otherDraft.call, "the distilled call commits to the code digest");
  const bare = pair("run_code");
  assert.equal(distillCheckpointDraft(bare.admission, bare.result), undefined);
});

void test("heal pairs are not distilled", () => {
  const { admission, result } = pair("heal");
  assert.equal(distillCheckpointDraft(admission, result), undefined);
});

void test("an edit pair distils with its path; a rollback delete-step line keeps its path", () => {
  const edit = pair("edit", { path: "doc.txt" });
  const editDraft = distillCheckpointDraft(edit.admission, edit.result);
  assert.ok(editDraft !== undefined);
  assert.equal(editDraft.tool, "edit");
  const rollback = pair("rollback", { path: "gone.txt" });
  const rollbackDraft = distillCheckpointDraft(rollback.admission, rollback.result);
  assert.ok(rollbackDraft !== undefined);
  assert.equal(rollbackDraft.tool, "rollback");
  // Distinct payloads: metadata-only rollback differs from a pathed rollback, and from edit.
  assert.notEqual(editDraft.call, rollbackDraft.call);
  const bareRollback = distillCheckpointDraft(...Object.values(pair("rollback")) as [AuditPairLine, AuditPairLine]);
  assert.ok(bareRollback !== undefined);
  assert.notEqual(bareRollback.call, rollbackDraft.call);
});

void test("an edit result without a path does not distil", () => {
  const { admission, result } = pair("edit");
  assert.equal(distillCheckpointDraft(admission, result), undefined);
});

function makeStateDir(t: TestContext): string {
  const base = mkdtempSync(join(tmpdir(), "realm-distill-"));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  return join(base, "state");
}

let callSeq = 0;
function writePair(stateDir: string, tool: string, extra: Partial<AuditEntryInput>): void {
  callSeq += 1;
  const correlationId = `call-${String(callSeq)}`;
  appendAudit(stateDir, { sessionId: SID, tool, outcome: "ok", phase: "admission", correlationId, ...extra });
  appendAudit(stateDir, { sessionId: SID, tool, outcome: "ok", phase: "result", correlationId, ...extra });
}

void test("ledger sync distils the new tools from real audit pairs, in audit order", (t) => {
  const stateDir = makeStateDir(t);
  writePair(stateDir, "checkpoint_create", {});
  writePair(stateDir, "edit", { path: "doc.txt" });
  writePair(stateDir, "rollback", {});
  writePair(stateDir, "checkpoint_list", {});
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID, now: () => new Date(AT) });
  assert.equal(ledger.syncNow(), 4);
  const records = readCheckpointRecords(stateDir, SID);
  assert.deepEqual(records.map((record) => record.tool), ["checkpoint_create", "edit", "rollback", "checkpoint_list"]);
  // A second sync is a no-op (auditSeq dedupe), so nothing double-counts.
  assert.equal(ledger.syncNow(), 0);
});

void test("an edit landed by the workspace (inner write pair, same correlation id) distils once as write", (t) => {
  const stateDir = makeStateDir(t);
  // The real dispatcher shape: edit admission, inner write admission+result, edit result —
  // all under one correlation id. The inner write admission overwrites the edit admission in
  // the pending map, so exactly one record (the write) is distilled.
  const correlationId = "edit-call-1";
  appendAudit(stateDir, { sessionId: SID, tool: "edit", outcome: "ok", phase: "admission", correlationId, path: "doc.txt" });
  appendAudit(stateDir, { sessionId: SID, tool: "write", outcome: "ok", phase: "admission", correlationId, path: "doc.txt", sha256: DIGEST });
  appendAudit(stateDir, { sessionId: SID, tool: "write", outcome: "ok", phase: "result", correlationId, path: "doc.txt", bytes: 7, sha256: DIGEST });
  appendAudit(stateDir, { sessionId: SID, tool: "edit", outcome: "ok", phase: "result", correlationId, path: "doc.txt" });
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID, now: () => new Date(AT) });
  assert.equal(ledger.syncNow(), 1);
  const records = readCheckpointRecords(stateDir, SID);
  assert.deepEqual(records.map((record) => record.tool), ["write"]);
});

void test("pseudonymized ledger jobs are v3 records with no session id; an undefined pseudonym skips job creation", (t) => {
  const stateDir = makeStateDir(t);
  writePair(stateDir, "checkpoint_create", {});
  const pseudonym = "0123456789abcdef";
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID, now: () => new Date(AT), pseudonymOf: () => pseudonym });
  assert.equal(ledger.syncNow(), 1);
  const jobs = ledger.jobs();
  assert.equal(jobs.length, 1);
  const record = jobs[0]?.record;
  assert.ok(record !== undefined && record.version === 3);
  assert.ok(!JSON.stringify(record).includes(SID), "session id never in a v3 job record");

  const blockedDir = makeStateDir(t);
  writePair(blockedDir, "checkpoint_create", {});
  const blocked = new CheckpointLedger({ stateDir: blockedDir, sessionId: SID, now: () => new Date(AT), pseudonymOf: () => undefined });
  assert.equal(blocked.syncNow(), 1);
  assert.deepEqual(blocked.jobs(), [], "no sessionId-bearing fallback record is minted");
});
