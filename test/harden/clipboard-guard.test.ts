// Phase 75 (SPE-41499) R6-4: no-clipboard-exfil default — deny by default,
// detect read/transfer shapes in audit lines, opt-in must name its code.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CLIPBOARD_EXFIL_PATTERNS,
  clipboardTransferAllowed,
  isClipboardExfilPattern,
  isClipboardTransferAllowed,
  isClipboardTransferDenied,
} from "../../src/harden/clipboard-guard.js";

void test("R6-4: clipboard transfer is denied by default", () => {
  assert.equal(clipboardTransferAllowed, false);
  assert.equal(isClipboardTransferAllowed(), false);
  assert.equal(isClipboardTransferAllowed(null), false);
  assert.equal(isClipboardTransferAllowed({}), false);
  assert.equal(isClipboardTransferAllowed({ clipboardTransfer: "denied" }), false);
  assert.equal(isClipboardTransferDenied({}), true);
  assert.equal(isClipboardTransferDenied({ clipboardTransfer: "denied" }), true);
});

void test("R6-4: opt-in must name its code — allowed without a code stays denied", () => {
  assert.equal(isClipboardTransferAllowed({ clipboardTransfer: "allowed" }), false);
  assert.equal(isClipboardTransferAllowed({ clipboardTransfer: "allowed", clipboardTransferOptInCode: "" }), false);
  assert.equal(isClipboardTransferAllowed({ clipboardTransfer: "allowed", clipboardTransferOptInCode: "x" }), false);
  assert.equal(
    isClipboardTransferAllowed({ clipboardTransfer: "allowed", clipboardTransferOptInCode: "CLIPBOARD-OPT-IN-001" }),
    true,
  );
});

void test("R6-4: clipboard read/transfer shapes are detected in audit lines", () => {
  for (const line of [
    '{"event":"clipboard_read","sessionId":"s1"}',
    '{"event":"clipboard_file_transfer","bytes":12}',
    '{"event":"channel.transfer","b64":"AAAA"}',
    '{"clipboard-transfer":true}',
    '{"tool":"clipboard","payload":{"b64":"QUJD"}}',
  ]) {
    assert.equal(isClipboardExfilPattern(line), true, `expected detection for ${line}`);
  }
  assert.equal(isClipboardExfilPattern({ event: "clipboard_read" }), true);
});

void test("R6-4: clean audit lines do not match the narrow pattern set", () => {
  assert.equal(isClipboardExfilPattern('{"level":"info","code":"OK","correlationId":"corr-1"}'), false);
  assert.equal(isClipboardExfilPattern(""), false);
  assert.equal(isClipboardExfilPattern(null), false);
  assert.ok(CLIPBOARD_EXFIL_PATTERNS.length >= 5, "pattern set must stay narrow but explicit");
});
