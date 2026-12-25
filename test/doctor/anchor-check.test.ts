// The anchor doctor item (Phase 92): pending/failed counts only, the funded-pubkey hint when
// jobs wait, and a fail for a corrupt keypair. Probe-fake cases pin the status mapping; the
// filesystem case folds real queue files.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { anchorCheck, type AnchorReading } from "../../src/doctor/anchor-check.js";
import { loadOrGenerateAnchorKey } from "../../src/audit/anchor-key.js";

function reading(overrides: Partial<AnchorReading> = {}): AnchorReading {
  return { pending: 0, failed: 0, anchored: 0, publicKey: undefined, corrupt: false, ...overrides };
}

void test("anchor item passes with no jobs and no keypair, naming counts only", () => {
  const result = anchorCheck({ stateDir: "/unused", probe: () => reading({ anchored: 2 }) });
  assert.equal(result.id, "anchor");
  assert.equal(result.status, "pass");
  assert.match(result.detail, /0 pending, 0 failed, 2 anchored/);
  assert.equal(result.fix, null);
});

void test("pending jobs without a keypair warn and name the key command; with a keypair they name the pubkey and faucet", () => {
  const noKey = anchorCheck({ stateDir: "/unused", probe: () => reading({ pending: 3 }) });
  assert.equal(noKey.status, "warn");
  assert.match(noKey.detail, /3 pending/);
  assert.match(noKey.fix ?? "", /realm anchor key --pubkey/);

  const pubkey = "11111111111111111111111111111112";
  const withKey = anchorCheck({ stateDir: "/unused", probe: () => reading({ pending: 1, publicKey: pubkey }) });
  assert.equal(withKey.status, "warn");
  assert.match(withKey.detail, new RegExp(pubkey));
  assert.match(withKey.fix ?? "", /faucet\.solana\.com/);
});

void test("failed jobs warn with counts; a corrupt keypair fails", () => {
  const failed = anchorCheck({ stateDir: "/unused", probe: () => reading({ pending: 2, failed: 1, publicKey: "PubKey111111111111111111111111111111111" }) });
  assert.equal(failed.status, "warn");
  assert.match(failed.detail, /1 failed/);
  assert.match(failed.detail, /PubKey/);

  const corrupt = anchorCheck({ stateDir: "/unused", probe: () => reading({ pending: 1, corrupt: true }) });
  assert.equal(corrupt.status, "fail");
  assert.match(corrupt.detail, /corrupt/);
  assert.match(corrupt.fix ?? "", /0600/);
});

void test("93 cadence detail: pending cadence jobs are counted only when present", () => {
  const plain = anchorCheck({ stateDir: "/unused", probe: () => reading({ pending: 1 }) });
  assert.doesNotMatch(plain.detail, /cadence/);
  const cadence = anchorCheck({ stateDir: "/unused", probe: () => reading({ pending: 2, cadencePending: 1 }) });
  assert.match(cadence.detail, /2 pending, 0 failed, 0 anchored anchor job\(s\); 1 pending cadence digest job\(s\)/);
});

void test("the default probe folds real queue files and reads the daemon pubkey", (t) => {
  const stateDir = makeStateDir(t);
  const material = loadOrGenerateAnchorKey(stateDir);
  const ledger = join(stateDir, "ledger");
  mkdirSync(ledger, { recursive: true });
  const record = { version: 1, sessionId: "sess-1", lineCount: 1, rootSha256: "a".repeat(64), createdAt: "2026-01-01T00:00:00.000Z" };
  const lines = [
    JSON.stringify({ kind: "created", receiptId: "anc-1", at: "2026-01-01T00:00:00.000Z", record }),
    JSON.stringify({ kind: "attempt", receiptId: "anc-1", at: "2026-01-01T00:01:00.000Z", attempts: 2, lastError: "SCHEMA_INVALID", nextAttemptAt: "2026-01-01T00:02:00.000Z" }),
    JSON.stringify({ kind: "created", receiptId: "anc-2", at: "2026-01-01T00:00:00.000Z", record: { ...record, lineCount: 2 } }),
    JSON.stringify({ kind: "anchored", receiptId: "anc-2", at: "2026-01-01T00:01:00.000Z", signature: "sig" }),
  ];
  writeFileSync(join(ledger, "sess-1.anchors.jsonl"), `${lines.join("\n")}\n`, "utf8");
  const result = anchorCheck({ stateDir });
  assert.equal(result.status, "warn");
  assert.match(result.detail, /1 pending, 1 failed, 1 anchored/);
  assert.match(result.detail, new RegExp(material.publicKey));
  assert.ok(!result.detail.includes("sess-1"), "counts only: no session id in the detail");
  assert.ok(!result.detail.includes("anc-1"), "counts only: no receipt id in the detail");
});

function makeStateDir(t: TestContext): string {
  const base = mkdtempSync(join(tmpdir(), "realm-anchor-doctor-"));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  return join(base, "state");
}

void test("a ledger that cannot be listed is a warning, never an empty queue", (t) => {
  const stateDir = makeStateDir(t);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "ledger"), "");
  assert.equal(anchorCheck({ stateDir }).status, "warn");
});
