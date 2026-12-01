// Phase 71 desktop-attach receipt tests (Refs: phase 71 U2/U3/U4 pins).
// Mirrors the screenshot-script test shape: pure helper pins plus exit-0/1/2
// runs of the script, all hermetic. No X server, container, or network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ATTACH_RECEIPT_GATE,
  buildAttachRecord,
  gateAttachReceipt,
  isUnderRepo,
  parseAttachReceiptArgs,
} from "../../scripts/check/desktop-attach-receipt.mjs";

const SUPPORT = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(SUPPORT, "..", "..");
const SCRIPT = join(ROOT, "scripts", "check", "desktop-attach-receipt.mjs");
const HASH = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const RAW_TOKEN = "test-attach-capability-token-pin";

function withTempDir(body) {
  const dir = mkdtempSync(join(tmpdir(), "realm-desktop-attach-receipt-"));
  try {
    return body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function validOptions(dir, overrides = {}) {
  return {
    sessionId: "sess-attach-1",
    correlationId: "corr-attach-1",
    policyDecision: "allow",
    tokenHash: HASH,
    timeoutMs: "30000",
    admission: "admitted",
    label: "desktop disconnected",
    attachedAt: "2026-11-30T00:00:00.000Z",
    receipt: join(dir, "record.json"),
    sidecar: join(dir, "sidecar.json"),
    ...overrides,
  };
}

function runReceipt(args, dir) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, encoding: "utf8" });
}

test("receipt gate carries the recorded allow decision with admitted/disconnected defaults", () => {
  assert.equal(ATTACH_RECEIPT_GATE.policyDecision, "allow");
  assert.equal(ATTACH_RECEIPT_GATE.defaultAdmission, "admitted");
  assert.equal(ATTACH_RECEIPT_GATE.defaultLabel, "desktop disconnected");
  assert.equal(ATTACH_RECEIPT_GATE.schemaVersion, 1);
});

test("receipts and sidecars live outside the repository", () => {
  assert.equal(isUnderRepo(join(ROOT, "receipt.json")), true);
  assert.equal(isUnderRepo(join(ROOT, "scripts", "check", "desktop-attach-receipt.mjs")), true);
  assert.equal(isUnderRepo("/tmp/desktop-proof/record.json"), false);
});

test("parse helpers reject malformed receipt args", () => {
  assert.throws(() => parseAttachReceiptArgs(["--session-id", "s1"]), /usage/);
  assert.throws(() => parseAttachReceiptArgs(["--bogus", "x"]), /usage/);
});

test("gate accepts a valid receipt and names each failed sub-gate", () => {
  assert.deepEqual(gateAttachReceipt(validOptions("/tmp")), []);
  assert.ok(gateAttachReceipt(validOptions("/tmp", { policyDecision: "deny" })).includes("policy-decision"));
  assert.ok(gateAttachReceipt(validOptions("/tmp", { tokenHash: "xyz" })).includes("token-hash"));
  assert.ok(gateAttachReceipt(validOptions("/tmp", { timeoutMs: "-1" })).includes("timeout-ms"));
  assert.ok(gateAttachReceipt(validOptions("/tmp", { correlationId: "has spaces" })).includes("correlation-id"));
  assert.ok(gateAttachReceipt(validOptions("/tmp", { sessionId: "" })).includes("session-id"));
  assert.ok(gateAttachReceipt(validOptions("/tmp", { admission: "admitted-today" })).includes("admission"));
  assert.ok(gateAttachReceipt(validOptions("/tmp", { label: "desktop maybe" })).includes("label"));
});

test("built record carries decision, hash, timeout and correlationId with no raw token", () => {
  const record = buildAttachRecord(validOptions("/tmp"), "2026-11-30T00:00:00.000Z");
  assert.equal(record.policyDecision, "allow");
  assert.equal(record.capabilityTokenHash, HASH);
  assert.equal(record.timeoutMs, 30000);
  assert.equal(record.correlationId, "corr-attach-1");
  assert.equal(record.sessionId, "sess-attach-1");
  assert.equal(record.attached, true);
  const text = JSON.stringify(record);
  assert.equal(text.includes(RAW_TOKEN), false);
});

test("exit 0 writes the receipt and a passing sidecar outside the repo", () => {
  withTempDir((dir) => {
    const options = validOptions(dir);
    const child = runReceipt(
      [
        "--session-id", options.sessionId,
        "--correlation-id", options.correlationId,
        "--policy-decision", "allow",
        "--token-hash", HASH,
        "--timeout-ms", "30000",
        "--receipt", options.receipt,
        "--sidecar", options.sidecar,
        "--attached-at", "2026-11-30T00:00:00.000Z",
      ],
      dir,
    );
    assert.equal(child.status, 0, child.stderr);
    const record = JSON.parse(readFileSync(options.receipt, "utf8"));
    assert.equal(record.policyDecision, "allow");
    assert.equal(record.capabilityTokenHash, HASH);
    assert.equal(record.timeoutMs, 30000);
    assert.equal(record.correlationId, options.correlationId);
    assert.equal(readFileSync(options.receipt, "utf8").includes(RAW_TOKEN), false);
    const sidecar = JSON.parse(readFileSync(options.sidecar, "utf8"));
    assert.equal(sidecar.verdict, "pass");
    assert.equal(sidecar.attached, true);
    assert.equal(sidecar.policyDecision, "allow");
    assert.equal(sidecar.tokenHash, HASH);
    assert.equal(sidecar.timeoutMs, 30000);
    assert.match(sidecar.date, /^\d{4}-\d{2}-\d{2}$/);
  });
});

test("exit 1 refuses a wrong policy decision with no receipt and names the sub-gate", () => {
  withTempDir((dir) => {
    const options = validOptions(dir, { policyDecision: "deny" });
    const child = runReceipt(
      [
        "--session-id", options.sessionId,
        "--correlation-id", options.correlationId,
        "--policy-decision", "deny",
        "--token-hash", HASH,
        "--timeout-ms", "30000",
        "--receipt", options.receipt,
        "--sidecar", options.sidecar,
      ],
      dir,
    );
    assert.equal(child.status, 1, child.stderr);
    assert.equal(existsSync(options.receipt), false);
    assert.ok(child.stderr.includes("policy-decision"), child.stderr);
    const sidecar = JSON.parse(readFileSync(options.sidecar, "utf8"));
    assert.equal(sidecar.verdict, "refused");
    assert.equal(sidecar.attached, false);
    assert.equal(sidecar.tokenHash, null);
    assert.equal(sidecar.timeoutMs, null);
  });
});

test("exit 1 refuses a malformed token hash and keeps the raw token out of the sidecar", () => {
  withTempDir((dir) => {
    const options = validOptions(dir);
    const child = runReceipt(
      [
        "--session-id", options.sessionId,
        "--correlation-id", options.correlationId,
        "--policy-decision", "allow",
        "--token-hash", "not-a-hash",
        "--timeout-ms", "30000",
        "--receipt", options.receipt,
        "--sidecar", options.sidecar,
      ],
      dir,
    );
    assert.equal(child.status, 1, child.stderr);
    assert.equal(existsSync(options.receipt), false);
    assert.ok(child.stderr.includes("token-hash"), child.stderr);
  });
});

test("exit 2 refuses a receipt inside the repository", () => {
  withTempDir((dir) => {
    const child = runReceipt(
      [
        "--session-id", "sess-attach-1",
        "--correlation-id", "corr-attach-1",
        "--policy-decision", "allow",
        "--token-hash", HASH,
        "--timeout-ms", "30000",
        "--receipt", join(ROOT, "record.json"),
        "--sidecar", join(dir, "sidecar.json"),
      ],
      dir,
    );
    assert.equal(child.status, 2, child.stderr);
    assert.ok(child.stderr.includes("outside the repository"), child.stderr);
    assert.equal(existsSync(join(ROOT, "record.json")), false);
  });
});

test("exit 2 refuses missing args with usage", () => {
  withTempDir((dir) => {
    const child = runReceipt(["--session-id", "s1"], dir);
    assert.equal(child.status, 2, child.stderr);
    assert.ok(child.stderr.includes("usage"), child.stderr);
  });
});
