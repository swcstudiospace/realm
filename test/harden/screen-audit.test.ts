// Phase 75 (SPE-41499) R6-3: screen pixels/bytes/hash/b64 never in audit or
// log lines — positive (clean line passes) and negative (carriers fail).
import assert from "node:assert/strict";
import { test } from "node:test";
import { assertScreenAbsent, isScreenContentAbsent, screenExfiltrationAudit } from "../../src/harden/screen-audit.js";

const CLEAN = '{"level":"info","code":"OK","correlationId":"corr-1","tool":"status"}';

void test("R6-3 positive: a clean audit line carries no screen content", () => {
  assert.equal(isScreenContentAbsent(CLEAN), true);
  assert.equal(assertScreenAbsent(CLEAN), true);
  assert.equal(screenExfiltrationAudit.assertScreenAbsent(CLEAN), true);
});

void test("R6-3 negative: PNG/JPEG base64 and data-URI carriers fail", () => {
  assert.equal(isScreenContentAbsent('{"payload":"iVBORw0KGgoAAAANSUhEUg"}'), false);
  assert.equal(isScreenContentAbsent('{"frame":"/9j/4AAQSkZJRgABAQAAAQABAAD"}'), false);
  assert.equal(isScreenContentAbsent('{"img":"data:image/png;base64,iVBORw0KGgo"}'), false);
});

void test("R6-3 negative: a known screenshot hash or b64 fragment in the line fails", () => {
  const hash = "a".repeat(64);
  const line = `{"code":"OK","imageHash":"${hash}"}`;
  assert.equal(isScreenContentAbsent(line), false);
  assert.equal(isScreenContentAbsent(`{"note":"${hash}"}`, { imageHash: hash }), false);
  assert.equal(isScreenContentAbsent(`{"note":"fragment-QUJDREVGRw=="}`, { imageB64Fragment: "QUJDREVGRw==" }), false);
  assert.equal(isScreenContentAbsent(CLEAN, { imageHash: hash }), true);
});

void test("R6-3 negative: raw PNG bytes and screen-keyed b64 runs fail", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
  assert.equal(isScreenContentAbsent(png), false);
  assert.equal(isScreenContentAbsent(`{"pixels_b64":"${"QUJD".repeat(20)}"}`), false);
  assert.equal(isScreenContentAbsent('{"screenshot_bytes":[137,80,78,71]}'), false);
});

void test("R6-3: unreadable input fails closed", () => {
  assert.equal(isScreenContentAbsent(""), false);
  assert.equal(isScreenContentAbsent(null), false);
  assert.equal(isScreenContentAbsent(undefined), false);
  assert.equal(isScreenContentAbsent(42), false);
});
