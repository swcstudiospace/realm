// realm reset verify (Realm 20 E18, FF-R-5): a reset receipt is accepted only when its digest holds and the session's hash-chained
// audit log holds the `reset.end` result line that names it. A hand-written body with a recomputed digest verifies on its own;
// without the daemon's line it is refused.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseResetVerifyArgs, runResetVerify } from "../../src/cli/reset-verify.js";
import { appendAudit } from "../../src/audit/log.js";
import { issueResetReceipt, type ResetReceipt } from "../../src/core/reset-contract.js";

const SESSION = "p0123456789ab";
const IMAGE = `registry.example.com/realm/workload@sha256:${"1".repeat(64)}`;

function stateDir(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "realm-reset-verify-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function receiptOf(overrides: Partial<{ sessionId: string; resetId: string }> = {}): ResetReceipt {
  return issueResetReceipt({
    resetId: overrides.resetId ?? `rst-${"a".repeat(24)}`,
    sessionId: overrides.sessionId ?? SESSION,
    workspaceRoot: "/srv/work",
    inventoryDigest: "2".repeat(64),
    snapshot: { checkpointId: "ck1", contentDigest: "3".repeat(64) },
    lineageNode: { id: "n1", hash: "4".repeat(64) },
    bindingReceiptDigest: "5".repeat(64),
    imageDigest: IMAGE,
    completedAt: new Date("2026-12-19T10:00:00.000Z"),
  });
}

function endLine(dir: string, receipt: ResetReceipt, outcome: "ok" | "RESET_ROLLED_BACK" = "ok"): void {
  appendAudit(dir, { sessionId: receipt.sessionId, tool: "reset.end", outcome, phase: "result", correlationId: receipt.resetId, sha256: receipt.digest });
}

const reader = (receipt: unknown): ((path: string) => string) => () => JSON.stringify(receipt);

void test("the arguments are one receipt file and an optional --offline, nothing else", () => {
  assert.deepEqual(parseResetVerifyArgs(["r.json"]), { file: "r.json", offline: false });
  assert.deepEqual(parseResetVerifyArgs(["--offline", "r.json"]), { file: "r.json", offline: true });
  for (const words of [[], ["--offline"], ["a.json", "b.json"], ["a.json", "--bogus"], ["--offline", "--offline", "a.json"]]) {
    assert.equal(parseResetVerifyArgs(words), undefined, words.join(" "));
  }
});

void test("a receipt the audit chain anchors is accepted", (t) => {
  const dir = stateDir(t);
  const receipt = receiptOf();
  endLine(dir, receipt);
  const result = runResetVerify({ file: "r.json", offline: false }, { stateDir: dir, readReceiptFile: reader(receipt) });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), { accepted: true, contractId: "realm-reset-receipt", contractVersion: "1.0", reason: "accepted", anchor: "anchored" });
});

void test("FF-R-5: a body written by hand with a recomputed digest is refused: the chain holds no line for it", (t) => {
  const dir = stateDir(t);
  const real = receiptOf();
  endLine(dir, real);
  const forged = receiptOf({ resetId: `rst-${"b".repeat(24)}` });
  assert.equal(runResetVerify({ file: "f.json", offline: true }, { stateDir: undefined, readReceiptFile: reader(forged) }).exitCode, 0, "the digest alone proves nothing");
  const result = runResetVerify({ file: "f.json", offline: false }, { stateDir: dir, readReceiptFile: reader(forged) });
  assert.equal(result.exitCode, 1);
  const verdict = JSON.parse(result.stdout) as { accepted: boolean; reason: string; anchor: string };
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.reason, "unanchored:not-anchored");
  assert.equal(verdict.anchor, "not-anchored");
});

void test("a reset that ended in a refusal is no anchor, a session with no audit file is refused, and a broken chain trusts nothing", (t) => {
  const dir = stateDir(t);
  const receipt = receiptOf();
  endLine(dir, receipt, "RESET_ROLLED_BACK");
  const verify = (d: string | undefined): { exitCode: number; reason: string } => {
    const result = runResetVerify({ file: "r.json", offline: false }, { stateDir: d, readReceiptFile: reader(receipt) });
    return { exitCode: result.exitCode, reason: (JSON.parse(result.stdout) as { reason: string }).reason };
  };
  assert.deepEqual(verify(dir), { exitCode: 1, reason: "unanchored:not-anchored" });
  assert.deepEqual(verify(stateDir(t)), { exitCode: 1, reason: "unanchored:no-chain" });
  assert.deepEqual(verify(undefined), { exitCode: 1, reason: "unanchored:no-chain" });
  endLine(dir, receipt);
  assert.equal(verify(dir).exitCode, 0);
  appendFileSync(join(dir, "audit", `${SESSION}.jsonl`), '{"tampered":true}\n');
  assert.deepEqual(verify(dir), { exitCode: 1, reason: "unanchored:chain-invalid" });
});

void test("a tampered or malformed receipt is refused before the chain is read, and an unreadable file is a usage error", (t) => {
  const dir = stateDir(t);
  const receipt = receiptOf();
  endLine(dir, receipt);
  const tampered = { ...receipt, imageDigest: IMAGE.replace(/1/g, "3") };
  assert.equal((JSON.parse(runResetVerify({ file: "r.json", offline: false }, { stateDir: dir, readReceiptFile: reader(tampered) }).stdout) as { reason: string }).reason, "digest-mismatch");
  assert.equal((JSON.parse(runResetVerify({ file: "r.json", offline: false }, { stateDir: dir, readReceiptFile: reader({ digest: receipt.digest }) }).stdout) as { reason: string }).reason, "malformed");
  const unreadable = runResetVerify(
    { file: "r.json", offline: false },
    {
      stateDir: dir,
      readReceiptFile: () => {
        throw new Error("ENOENT");
      },
    },
  );
  assert.equal(unreadable.exitCode, 2);
});
