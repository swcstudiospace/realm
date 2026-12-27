// Tool-call checkpoint chain + async anchor (Anda n2-3, SPE-45718): the
// distillation of audit pairs into hash-chained checkpoint records, the
// derivation of the chain from the audit log, and the pending-anchor queue
// with receipt ids over the anchor machinery. The audit pairs are written
// with the real appendAudit, and the integration test drives the real
// dispatcher, so the shapes under test are the shapes production writes.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnchorError, buildAnchorRecord, splitAuditLines } from "../../src/audit/anchor.js";
import { RealmError } from "../../src/core/errors.js";
import { appendAudit, type AuditEntryInput } from "../../src/audit/log.js";
import {
  CheckpointLedger,
  distillCheckpointDraft,
  receiptIdForAnchor,
  verifyCheckpointChain,
  type AuditPairLine,
} from "../../src/audit/checkpoint-chain.js";
import { anchorRetryDelayMs } from "../../src/audit/anchor-publish.js";
import { makeHarness, SESSION, WORKLOAD } from "../support/fake-tools.js";

const SID = "s3-ledger";
const AT = "2026-12-08T00:00:00.000Z";
const DIGEST = "a".repeat(64);

function sha(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeStateDir(t: TestContext): string {
  const base = mkdtempSync(join(tmpdir(), "realm-ledger-"));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  return join(base, "state");
}

let callSeq = 0;

// Writes one admission + result pair with the real audit writer. The two
// entries are stated in full, as the dispatcher and the workspace handlers
// state them (a failed write's result line carries no facts).
function writePair(
  stateDir: string,
  admission: Partial<AuditEntryInput>,
  result: Partial<AuditEntryInput>,
): void {
  callSeq += 1;
  const correlationId = `call-${String(callSeq)}`;
  const tool = admission.tool ?? result.tool ?? "status";
  appendAudit(stateDir, {
    sessionId: SID,
    tool,
    outcome: "ok",
    phase: "admission",
    correlationId,
    ...admission,
  });
  appendAudit(stateDir, {
    sessionId: SID,
    tool,
    outcome: "ok",
    phase: "result",
    correlationId,
    ...result,
  });
}

function writeOkPair(stateDir: string): void {
  writePair(
    stateDir,
    { tool: "write", path: "doc.txt", sha256: DIGEST },
    { tool: "write", path: "doc.txt", bytes: 7, sha256: DIGEST },
  );
}

void test("n2-3 distill: a write's payload is its path, bytes and content digest", () => {
  const admission: AuditPairLine = { tool: "write", path: "doc.txt", sha256: DIGEST };
  const result: AuditPairLine = {
    phase: "result",
    sessionId: SID,
    correlationId: "c1",
    tool: "write",
    outcome: "ok",
    at: AT,
    seq: 2,
    path: "doc.txt",
    bytes: 5,
    sha256: DIGEST,
  };
  const draft = distillCheckpointDraft(admission, result);
  assert.ok(draft);
  assert.equal(draft.call, sha(`{"bytes":5,"path":"doc.txt","sha256":"${DIGEST}","tool":"write"}`));
  assert.equal(draft.auditSeq, 2);
  assert.equal(draft.at, AT);
  assert.equal(draft.outcome, "ok");
});

void test("n2-3 distill: a failed write falls back to the admission digest, with no result facts", () => {
  const admission: AuditPairLine = { tool: "write", path: "doc.txt", sha256: DIGEST };
  const result: AuditPairLine = {
    phase: "result",
    sessionId: SID,
    correlationId: "c1",
    tool: "write",
    outcome: "POLICY_DENIED",
    at: AT,
    seq: 2,
    path: "doc.txt",
  };
  const draft = distillCheckpointDraft(admission, result);
  assert.ok(draft);
  assert.equal(draft.call, sha(`{"path":"doc.txt","sha256":"${DIGEST}","tool":"write"}`));
  assert.equal(draft.outcome, "POLICY_DENIED");
});

void test("n2-3 distill: read, list, and the metadata-only tools", () => {
  const base: AuditPairLine = { sessionId: SID, correlationId: "c1", at: AT, seq: 4, phase: "result", outcome: "ok" };
  const read = distillCheckpointDraft(
    { tool: "read", path: "doc.txt" },
    { ...base, tool: "read", path: "doc.txt", bytes: 9, sha256: DIGEST },
  );
  assert.equal(read?.call, sha(`{"bytes":9,"path":"doc.txt","sha256":"${DIGEST}","tool":"read"}`));
  const readMissing = distillCheckpointDraft(
    { tool: "read", path: "nope.txt" },
    { ...base, tool: "read", path: "nope.txt" },
  );
  assert.equal(readMissing?.call, sha(`{"path":"nope.txt","tool":"read"}`));
  const list = distillCheckpointDraft({ tool: "list", path: "." }, { ...base, tool: "list", path: "." });
  assert.equal(list?.call, sha(`{"path":".","tool":"list"}`));
  const status = distillCheckpointDraft({ tool: "status" }, { ...base, tool: "status" });
  assert.equal(status?.call, sha(`{"tool":"status"}`));
  const retry = distillCheckpointDraft({ tool: "retry" }, { ...base, tool: "retry" });
  assert.equal(retry?.call, sha(`{"tool":"retry"}`));
});

void test("n2-3 distill: exec payloads carry the redacted summary, argv and shell forms", () => {
  const base: AuditPairLine = { sessionId: SID, correlationId: "c1", at: AT, seq: 2, phase: "result", outcome: "ok", tool: "exec" };
  const argv = distillCheckpointDraft(
    { tool: "exec", execSummary: { argv: ["/usr/bin/agent", "--serve"] } },
    { ...base, execSummary: { argv: ["/usr/bin/agent", "--serve"] } },
  );
  assert.equal(argv?.call, sha(`{"execSummary":{"argv":["/usr/bin/agent","--serve"]},"tool":"exec"}`));
  const shell = distillCheckpointDraft(
    { tool: "exec", execSummary: { shell: true, scriptBytes: 11, sha256: DIGEST } },
    { ...base, execSummary: { shell: true, scriptBytes: 11, sha256: DIGEST } },
  );
  assert.equal(
    shell?.call,
    sha(`{"execSummary":{"scriptBytes":11,"sha256":"${DIGEST}","shell":true},"tool":"exec"}`),
  );
});

void test("n2-3 distill: the payload hash is independent of the lines' key order, and non-pairs do not distil", () => {
  const one = distillCheckpointDraft(
    { tool: "write", path: "doc.txt", sha256: DIGEST },
    { phase: "result", sessionId: SID, correlationId: "c1", tool: "write", outcome: "ok", at: AT, seq: 2, path: "doc.txt", bytes: 5, sha256: DIGEST },
  );
  const two = distillCheckpointDraft(
    { sha256: DIGEST, path: "doc.txt", tool: "write" },
    { sha256: DIGEST, bytes: 5, path: "doc.txt", seq: 2, at: AT, outcome: "ok", tool: "write", correlationId: "c1", sessionId: SID, phase: "result" },
  );
  assert.equal(one?.call, two?.call);
  const admissionPhase = distillCheckpointDraft(
    { tool: "write", path: "doc.txt", sha256: DIGEST },
    { phase: "admission", sessionId: SID, correlationId: "c1", tool: "write", outcome: "ok", at: AT, seq: 1 },
  );
  assert.equal(admissionPhase, undefined);
  const lifecycle = distillCheckpointDraft(
    { tool: "refresh.begin" },
    { phase: "result", sessionId: SID, correlationId: "c1", tool: "refresh.begin", outcome: "ok", at: AT, seq: 2 },
  );
  assert.equal(lifecycle, undefined);
  const noSeq = distillCheckpointDraft(
    { tool: "status" },
    { phase: "result", sessionId: SID, correlationId: "c1", tool: "status", outcome: "ok", at: AT },
  );
  assert.equal(noSeq, undefined);
});

void test("n2-3 ledger: a session id outside the safe shape is refused at construction", (t) => {
  const stateDir = makeStateDir(t);
  for (const sessionId of ["../escape", "a/b", "", "-leading-dash", "has space", "dot.name"]) {
    assert.throws(
      () => new CheckpointLedger({ stateDir, sessionId }),
      (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
      sessionId,
    );
  }
});

void test("n2-3: the anchor retry delay doubles from 5s to a 5-minute cap", () => {
  assert.equal(anchorRetryDelayMs(1), 5_000);
  assert.equal(anchorRetryDelayMs(2), 10_000);
  assert.equal(anchorRetryDelayMs(3), 20_000);
  assert.equal(anchorRetryDelayMs(20), 300_000);
});

void test("n2-3 ledger: pairs distil into a verified chain, once", (t) => {
  const stateDir = makeStateDir(t);
  writeOkPair(stateDir);
  writePair(
    stateDir,
    { tool: "exec", execSummary: { argv: [...WORKLOAD] } },
    { tool: "exec", execSummary: { argv: [...WORKLOAD] } },
  );
  writePair(stateDir, { tool: "status" }, { tool: "status" });
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID });
  assert.equal(ledger.syncNow(), 3);
  const records = ledger.records();
  assert.equal(records.length, 3);
  assert.deepEqual(
    records.map((record) => record.tool),
    ["write", "exec", "status"],
  );
  assert.deepEqual(
    records.map((record) => record.auditSeq),
    [2, 4, 6],
  );
  const firstRecord = records[0];
  assert.ok(firstRecord);
  assert.equal(firstRecord.prev, "0".repeat(64));
  const verification = verifyCheckpointChain(stateDir, SID);
  assert.equal(verification.ok, true);
  assert.equal(verification.records, 3);
  assert.equal(verification.head?.seq, 3);
  assert.equal(ledger.syncNow(), 0, "a second drain appends nothing");
});

void test("n2-3 ledger: a fresh instance resumes from the chain, backfilling nothing twice", (t) => {
  const stateDir = makeStateDir(t);
  writeOkPair(stateDir);
  const first = new CheckpointLedger({ stateDir, sessionId: SID });
  assert.equal(first.syncNow(), 1);
  const second = new CheckpointLedger({ stateDir, sessionId: SID });
  assert.equal(second.syncNow(), 0, "the rescan dedupes by the result line's audit seq");
  writeOkPair(stateDir);
  assert.equal(second.syncNow(), 1);
  assert.equal(second.records().length, 2);
  assert.equal(verifyCheckpointChain(stateDir, SID).ok, true);
});

void test("n2-3 ledger: a tampered record breaks the chain at its successor", (t) => {
  const stateDir = makeStateDir(t);
  writeOkPair(stateDir);
  writeOkPair(stateDir);
  writeOkPair(stateDir);
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID });
  assert.equal(ledger.syncNow(), 3);
  const file = join(stateDir, "ledger", `${SID}.chain.jsonl`);
  const lines = readFileSync(file, "utf8").split("\n");
  const second = JSON.parse(lines[1] ?? "{}") as Record<string, unknown>;
  second["outcome"] = "POLICY_DENIED";
  lines[1] = JSON.stringify(second);
  writeFileSync(file, lines.join("\n"));
  const verification = verifyCheckpointChain(stateDir, SID);
  assert.equal(verification.ok, false);
  assert.deepEqual(verification.broken, { line: 3, reason: "prev-mismatch" });
});

void test("n2-3 queue: the head's job is pending with a deterministic receipt, and a newer head supersedes it", (t) => {
  const stateDir = makeStateDir(t);
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID });
  writeOkPair(stateDir);
  assert.equal(ledger.syncNow(), 1);
  const jobs = ledger.jobs();
  assert.equal(jobs.length, 1);
  const first = jobs[0];
  assert.ok(first);
  assert.equal(first.state, "pending");
  assert.equal(first.record.lineCount, 2);
  assert.equal(first.receiptId, receiptIdForAnchor(SID, first.record));
  const auditBytes = readFileSync(join(stateDir, "audit", `${SID}.jsonl`));
  const expected = buildAnchorRecord({
    sessionId: SID,
    lines: splitAuditLines(auditBytes).slice(0, 2),
    createdAt: new Date(),
  });
  assert.equal(first.record.rootSha256, expected.rootSha256);
  writeOkPair(stateDir);
  writeOkPair(stateDir);
  assert.equal(ledger.syncNow(), 2);
  const after = ledger.jobs();
  assert.equal(after.length, 2);
  const superseded = after.find((job) => job.receiptId === first.receiptId);
  const pending = ledger.pendingJobs();
  assert.ok(superseded);
  assert.equal(superseded.state, "superseded");
  assert.equal(pending.length, 1);
  const pendingJob = pending[0];
  assert.ok(pendingJob);
  assert.equal(superseded.supersededBy, pendingJob.receiptId);
  assert.equal(pendingJob.record.lineCount, 6);
});

void test("n2-3 worker: no publisher keeps jobs pending, and calls are never blocked", async (t) => {
  const stateDir = makeStateDir(t);
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID });
  writeOkPair(stateDir);
  ledger.syncNow();
  await ledger.processAnchorsNow();
  const jobs = ledger.jobs();
  assert.equal(jobs.length, 1);
  const only = jobs[0];
  assert.ok(only);
  assert.equal(only.state, "pending");
  assert.equal(only.attempts, 0);
});

void test("n2-3 worker: a failed publish backs off, and a later success anchors with its signature", async (t) => {
  const stateDir = makeStateDir(t);
  let nowMs = Date.parse(AT);
  let calls = 0;
  let failing = true;
  const ledger = new CheckpointLedger({
    stateDir,
    sessionId: SID,
    now: () => new Date(nowMs),
    publisher: () => {
      calls += 1;
      if (failing) {
        return Promise.reject(new AnchorError("rpc unreachable", "SCHEMA_INVALID"));
      }
      return Promise.resolve({ signature: "sig-1" });
    },
  });
  writeOkPair(stateDir);
  ledger.syncNow();
  await ledger.processAnchorsNow();
  let job = ledger.jobs()[0];
  assert.ok(job);
  assert.equal(calls, 1);
  assert.equal(job.state, "pending");
  assert.equal(job.attempts, 1);
  assert.equal(job.lastError, "SCHEMA_INVALID");
  assert.equal(job.nextAttemptAt, new Date(nowMs + 5_000).toISOString());
  await ledger.processAnchorsNow();
  assert.equal(calls, 1, "a job that is not due is not retried");
  nowMs += 5_001;
  failing = false;
  await ledger.processAnchorsNow();
  job = ledger.jobs()[0];
  assert.ok(job);
  assert.equal(calls, 2);
  assert.equal(job.state, "anchored");
  assert.equal(job.signature, "sig-1");
  // The folded state survives a fresh instance: the queue file is the record.
  const reloaded = new CheckpointLedger({ stateDir, sessionId: SID });
  const reloadedJob = reloaded.jobs()[0];
  assert.ok(reloadedJob);
  assert.equal(reloadedJob.state, "anchored");
  // An anchored job is history: a newer head adds a pending job beside it.
  writeOkPair(stateDir);
  assert.equal(reloaded.syncNow(), 1);
  const states = reloaded.jobs().map((entry) => entry.state).sort();
  assert.deepEqual(states, ["anchored", "pending"]);
});

void test("n2-3 integration: real dispatcher calls distil through the audit-line poke", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "realm-ledger-it-"));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const stateDir = join(base, "state");
  const ledger = new CheckpointLedger({ stateDir, sessionId: SESSION });
  const h = makeHarness(t, {
    stateDir: () => stateDir,
    onAuditLine: () => {
      ledger.observe();
    },
  });
  const write = await h.dispatcher.call({ write: { path: "doc.txt", content: "updated" } });
  assert.equal(write.outcome, "done");
  const exec = await h.dispatcher.call({ exec: { argv: [...WORKLOAD] } });
  assert.equal(exec.outcome, "done");
  await ledger.flush();
  const records = ledger.records();
  assert.deepEqual(
    records.map((record) => record.tool),
    ["write", "exec"],
  );
  assert.equal(verifyCheckpointChain(h.stateDir, SESSION).ok, true);
  const pending = ledger.pendingJobs();
  assert.equal(pending.length, 1);
  const pendingJob = pending[0];
  assert.ok(pendingJob);
  assert.equal(pendingJob.record.lineCount, 4);
});
