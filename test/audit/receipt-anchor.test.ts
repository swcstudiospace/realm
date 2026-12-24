// The audit-chain anchor of a receipt (FF-R-5): only a result line of the expected tool, outcome ok and digest, in a chain that
// still verifies, anchors a receipt.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendAudit } from "../../src/audit/log.js";
import { auditAnchorOf } from "../../src/audit/receipt-anchor.js";

const SESSION = "p0123456789ab";
const DIGEST = "a".repeat(64);

const scratch: string[] = [];
after(() => {
  for (const dir of scratch) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function stateDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-receipt-anchor-")));
  scratch.push(dir);
  return dir;
}

void test("FF-R-5: a session with no audit file has no chain to anchor in", () => {
  assert.equal(auditAnchorOf(stateDir(), SESSION, { tool: "session.reap", digest: DIGEST }), "no-chain");
});

void test("FF-R-5: an id that is not a session id never reaches a chain, even one that would anchor", () => {
  const dir = stateDir();
  appendAudit(dir, { sessionId: SESSION, tool: "session.reap", outcome: "ok", phase: "result", sha256: DIGEST });
  assert.equal(auditAnchorOf(dir, SESSION, { tool: "session.reap", digest: DIGEST }), "anchored");
  assert.equal(auditAnchorOf(dir, `../audit/${SESSION}`, { tool: "session.reap", digest: DIGEST }), "no-chain");
});

void test("FF-R-5: only a result line of the expected tool, outcome ok and digest anchors the receipt", () => {
  const dir = stateDir();
  const expected = { tool: "session.reap", digest: DIGEST };
  appendAudit(dir, { sessionId: SESSION, tool: "session.reap", outcome: "ok", phase: "result", sha256: "b".repeat(64) });
  appendAudit(dir, { sessionId: SESSION, tool: "session.reap.intent", outcome: "ok", phase: "result", sha256: DIGEST });
  appendAudit(dir, { sessionId: SESSION, tool: "session.reap", outcome: "TOOL_TIMEOUT", phase: "result", sha256: DIGEST });
  appendAudit(dir, { sessionId: SESSION, tool: "session.reap", outcome: "ok", phase: "admission", sha256: DIGEST });
  assert.equal(auditAnchorOf(dir, SESSION, expected), "not-anchored", "a wrong digest, tool, outcome or phase anchors nothing");
  appendAudit(dir, { sessionId: SESSION, tool: "session.reap", outcome: "ok", phase: "result", sha256: DIGEST });
  assert.equal(auditAnchorOf(dir, SESSION, expected), "anchored");
});

void test("FF-R-5: a chain that no longer verifies anchors nothing, even when a matching line is in it", () => {
  const dir = stateDir();
  appendAudit(dir, { sessionId: SESSION, tool: "session.reap", outcome: "ok", phase: "result", sha256: DIGEST });
  appendAudit(dir, { sessionId: SESSION, tool: "other", outcome: "ok", phase: "result" });
  const file = join(dir, "audit", `${SESSION}.jsonl`);
  const lines = readFileSync(file, "utf8").split("\n");
  writeFileSync(file, [lines[0]?.replace("session.reap", "session.reaq") ?? "", ...lines.slice(1)].join("\n"));
  assert.equal(auditAnchorOf(dir, SESSION, { tool: "session.reaq", digest: DIGEST }), "chain-invalid");
});
