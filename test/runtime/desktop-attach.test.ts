// Unit tests for the desktop-attach backend (T310c slices E/F; API-DesktopAttach
// 1.0.0, C16 `SC-DesktopAttach`). Pure: every probe result is supplied, so
// these tests prove the refusal/state/probe/record rules, not the seams.
// Each test pins 1 acceptance criterion (AC-117..AC-120, AC-124) or 1 C16 rule.

import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendAudit } from "../../src/audit/log.js";
import { ERROR_CATALOGUE } from "../../src/core/errors.js";
import { RealmError } from "../../src/core/errors.js";
import { runChecks } from "../../src/doctor/checks.js";
import type { RuntimeConfig } from "../../src/runtime/config.js";
import { isDesktopImageRef, planCreate } from "../../src/runtime/driver/compute-driver-create.js";
import { refusalScope } from "../../src/runtime/driver/refusal.js";
import {
  DESKTOP_ATTACH_POLICY_DECISION,
  DESKTOP_ATTACH_TIMEOUT_MS,
  decideDesktopAttach,
  tokenHashOf,
  type DesktopAttachGate,
} from "../../src/runtime/desktop-transport.js";
import { driverConfig, validSandbox } from "./driver/fakes.js";
import {
  attachProbeOk,
  bootWithoutMachineOk,
  DESKTOP_BOOT_BUDGET_MS,
  DESKTOP_CONTRACT_VERSION,
  DESKTOP_PROBE_BUDGET,
  DESKTOP_PROOF_IMAGE,
  desktopState,
  isTokenHash,
  refuseAttach,
  refuseInput,
  secretFree,
  validateDesktopAttachRecord,
} from "../../src/runtime/desktop-attach.js";

const CORR = "corr-desktop-attach";
const HASH = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

// Contract pin: this module implements API-DesktopAttach 1.0.0 against the
// Phase 70 proof image only (slice E scope).
void test("contract pin: version 1.0.0 against the Phase 70 proof image", () => {
  assert.equal(DESKTOP_CONTRACT_VERSION, "1.0.0");
  assert.equal(DESKTOP_PROOF_IMAGE, "localhost/realm-desktop-proof:phase70");
  assert.deepEqual(DESKTOP_PROBE_BUDGET, { attempts: 3, timeoutMs: 30000 });
  assert.equal(DESKTOP_BOOT_BUDGET_MS, 60000);
});

// AC-119 (slice F): Omp starts with no machine and the state answers
// disconnected; the answer carries no session bytes, only labels.
void test("AC-119: state answers disconnected with no machine present", () => {
  const response = desktopState({ admitted: false, machinePresent: false }, CORR);
  assert.equal(response.admission, "refused-until-phase-71");
  assert.equal(response.label, "desktop disconnected");
  assert.equal(response.correlationId, CORR);
  assert.equal(bootWithoutMachineOk(59000), true);
  assert.equal(bootWithoutMachineOk(60000), true);
  assert.equal(bootWithoutMachineOk(60001), false);
});

// AC-117 (NON-ADMISSION, R12): attach refuses fail-closed with a catalogue
// code while the image is unadmitted; 0 session bytes land.
void test("AC-117: attach refuses REALM_NOT_ACTIVE until Phase 71 admits", () => {
  const refused = refuseAttach(CORR);
  assert.equal(refused.code, "REALM_NOT_ACTIVE");
  assert.equal(refused.retryable, true);
  assert.equal(refused.correlationId, CORR);
  const response = desktopState({ admitted: false, machinePresent: false }, CORR);
  assert.equal(response.admission, "refused-until-phase-71");
});

// AC-120 (threat X15 elevation): input without a capability token refuses
// POLICY_DENIED; the admitted+machine state reports connected.
void test("AC-120: input without a token refuses POLICY_DENIED", () => {
  const refused = refuseInput(CORR);
  assert.equal(refused.code, "POLICY_DENIED");
  assert.equal(refused.retryable, false);
  assert.equal(refused.correlationId, CORR);
  const connected = desktopState({ admitted: true, machinePresent: true }, CORR);
  assert.equal(connected.admission, "admitted");
  assert.equal(connected.label, "desktop connected");
  const admittedNoMachine = desktopState({ admitted: true, machinePresent: false }, CORR);
  assert.equal(admittedNoMachine.label, "desktop disconnected");
});

// AC-118: the transport probe completes only on 3 consecutive landings
// within the 30 s budget; anything else is not a completion.
void test("AC-118: probe completes only on 3 consecutive landings within 30 s", () => {
  assert.equal(attachProbeOk([true, true, true], 30000), true);
  assert.equal(attachProbeOk([false, true, true, true], 12000), true);
  assert.equal(attachProbeOk([true, true], 5000), false);
  assert.equal(attachProbeOk([true, true, false], 5000), false);
  assert.equal(attachProbeOk([true, false, true, true], 5000), false);
  assert.equal(attachProbeOk([true, true, true], 30001), false);
  assert.equal(attachProbeOk([], 0), false);
});

// AC-124: every refusal carries a catalogue code only; refusal and state
// text carries no token or secret assignment.
void test("AC-124: refusals carry catalogue codes and secret-free text", () => {
  assert.equal(secretFree(refuseAttach(CORR).code), true);
  assert.equal(secretFree(refuseInput(CORR).code), true);
  assert.equal(secretFree(desktopState({ admitted: false, machinePresent: false }, CORR).label), true);
  assert.equal(secretFree("token=abc"), false);
  assert.equal(isTokenHash(HASH), true);
  assert.equal(isTokenHash("sha256:abc"), false);
  assert.equal(isTokenHash(""), false);
});

// C16 (`SC-DesktopAttach`): the persisted record validates closed keys and
// closed enums; unknown keys or mistyped members refuse SCHEMA_INVALID.
void test("C16: record validates closed keys, enums, and the token-hash shape", () => {
  const minimal = validateDesktopAttachRecord({ sessionId: "s1" });
  assert.equal(minimal.ok, true);
  const full = validateDesktopAttachRecord({
    sessionId: "s1",
    correlationId: CORR,
    schemaVersion: 1,
    admission: "refused-until-phase-71",
    label: "desktop disconnected",
    attached: false,
    policyDecision: "REALM_NOT_ACTIVE",
    timeoutMs: 30000,
    capabilityTokenHash: HASH,
    attachedAt: "2026-11-30T00:00:00.000Z",
  });
  assert.equal(full.ok, true);
  for (const bad of [
    null,
    "s1",
    {},
    { sessionId: "" },
    { sessionId: "s1", unknown: true },
    { sessionId: "s1", admission: "admitted-today" },
    { sessionId: "s1", label: "desktop maybe" },
    { sessionId: "s1", attached: "no" },
    { sessionId: "s1", capabilityTokenHash: "raw-token-value" },
    { sessionId: "s1", schemaVersion: 2 },
  ]) {
    const result = validateDesktopAttachRecord(bad);
    if (result.ok) {
      assert.fail("expected a SCHEMA_INVALID refusal");
    } else {
      assert.equal(result.code, "SCHEMA_INVALID");
    }
  }
});

// WS4 (Phase 71 U3, AC-117): denied attach refuses REALM_NOT_ACTIVE retryable,
// joins the audit pair on the call id, and lands 0 session bytes.
void test("AC-117 WS4: denied attach is audited with the call id and lands 0 bytes", (t) => {
  const refused = refuseAttach(CORR);
  assert.equal(refused.code, "REALM_NOT_ACTIVE");
  assert.equal(refused.retryable, ERROR_CATALOGUE["REALM_NOT_ACTIVE"].retryable);
  assert.equal(refused.retryable, true);
  assert.equal(refused.correlationId, CORR);
  assert.deepEqual(Object.keys(refused).sort(), ["code", "correlationId", "retryable"]);
  const base = mkdtempSync(join(tmpdir(), "realm-desktop-attach-ac117-"));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const stateDir = join(base, "state");
  appendAudit(stateDir, { sessionId: "sess-desktop-ac117", tool: "desktop.attach", outcome: refused.code, phase: "admission", correlationId: CORR });
  appendAudit(stateDir, { sessionId: "sess-desktop-ac117", tool: "desktop.attach", outcome: refused.code, phase: "result", correlationId: CORR });
  const lines = readFileSync(join(stateDir, "audit", "sess-desktop-ac117.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map((line) => line["correlationId"]), [CORR, CORR]);
  assert.deepEqual(lines.map((line) => line["outcome"]), [refused.code, refused.code]);
  for (const line of lines) {
    assert.equal(typeof line["bytes"], "undefined");
  }
  const record = validateDesktopAttachRecord({ sessionId: "sess-desktop-ac117", correlationId: refused.correlationId, admission: "refused-until-phase-71", label: "desktop disconnected", attached: false, policyDecision: refused.code, timeoutMs: 30000 });
  assert.ok(record.ok);
  assert.equal(record.record.correlationId, CORR);
  assert.equal(record.record.policyDecision, "REALM_NOT_ACTIVE");
  assert.equal("bytes" in record.record, false);
});

// WS4 (Phase 71 U3, AC-120): input without an input-capability token refuses
// POLICY_DENIED non-retryable, audited with the call id, 0 bytes land.
void test("AC-120 WS4: input without a token is audited POLICY_DENIED with 0 bytes", (t) => {
  const refused = refuseInput(CORR);
  assert.equal(refused.code, "POLICY_DENIED");
  assert.equal(refused.retryable, ERROR_CATALOGUE["POLICY_DENIED"].retryable);
  assert.equal(refused.retryable, false);
  assert.equal(refused.correlationId, CORR);
  assert.deepEqual(Object.keys(refused).sort(), ["code", "correlationId", "retryable"]);
  const base = mkdtempSync(join(tmpdir(), "realm-desktop-input-ac120-"));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const stateDir = join(base, "state");
  appendAudit(stateDir, { sessionId: "sess-desktop-ac120", tool: "desktop.input", outcome: refused.code, phase: "admission", correlationId: CORR });
  appendAudit(stateDir, { sessionId: "sess-desktop-ac120", tool: "desktop.input", outcome: refused.code, phase: "result", correlationId: CORR });
  const lines = readFileSync(join(stateDir, "audit", "sess-desktop-ac120.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map((line) => line["correlationId"]), [CORR, CORR]);
  assert.deepEqual(lines.map((line) => line["outcome"]), [refused.code, refused.code]);
  for (const line of lines) {
    assert.equal(typeof line["bytes"], "undefined");
  }
});

// WS4 (Phase 71 U3, AC-119 + receipt-join): state answers disconnected with no
// machine, 0 pixels/bytes; refusal, state, and record share the call id and the
// record carries no raw token.
void test("AC-119 WS4: disconnected state joins the refusal receipt with 0 pixels/bytes", () => {
  const state = desktopState({ admitted: false, machinePresent: false }, CORR);
  assert.equal(state.admission, "refused-until-phase-71");
  assert.equal(state.label, "desktop disconnected");
  assert.equal(state.correlationId, CORR);
  assert.deepEqual(Object.keys(state).sort(), ["admission", "correlationId", "label"]);
  assert.equal(JSON.stringify(state).includes("bytes"), false);
  assert.equal(JSON.stringify(state).includes("pixel"), false);
  assert.equal(secretFree(JSON.stringify(state)), true);
  const attach = refuseAttach(CORR);
  const input = refuseInput(CORR);
  assert.equal(attach.correlationId, state.correlationId);
  assert.equal(input.correlationId, state.correlationId);
  const record = validateDesktopAttachRecord({ sessionId: "sess-desktop-ac119", correlationId: state.correlationId, admission: state.admission, label: state.label, attached: false, policyDecision: attach.code, timeoutMs: 30000, capabilityTokenHash: HASH });
  assert.ok(record.ok);
  assert.equal(record.record.correlationId, CORR);
  assert.equal(secretFree(JSON.stringify(record.record)), true);
  assert.equal(JSON.stringify(record.record).includes("raw-token"), false);
});

// Phase 71 U2/U3/U4 pins (Refs: phase 71 U2/U3/U4): the allow-path decision
// through the existing seams. Gate first, then the probe rule, then the
// validated receipt. Observable behavior only; no source-text assertions.
const ALLOW_GATE: DesktopAttachGate = { check: () => ({ ok: true }) };
const DENY_GATE: DesktopAttachGate = { check: () => ({ ok: false }) };
const ATTACH_TOKEN = "test-attach-capability-token";

// AC-120/X15 via the decision seam: without an admitting gate the attach
// refuses POLICY_DENIED non-retryable, the same code as the input refusal.
// No gate at all fails closed the same way.
void test("Phase 71 pins: decideDesktopAttach gate-fail refuses POLICY_DENIED with no token", () => {
  const expected = refuseInput(CORR);
  assert.equal(expected.code, "POLICY_DENIED");
  for (const gate of [undefined, DENY_GATE] as const) {
    const outcome = decideDesktopAttach(gate, {
      sessionId: "sess-desktop-gate",
      correlationId: CORR,
      token: undefined,
      admitted: true,
      machinePresent: false,
      attempts: [true, true, true],
      elapsedMs: 30000,
    });
  assert.ok(!outcome.ok);
  assert.equal(outcome.refusal.code, "POLICY_DENIED");
  assert.equal(outcome.refusal.retryable, false);
  assert.equal(outcome.refusal.correlationId, CORR);
  assert.deepEqual(Object.keys(outcome.refusal).sort(), ["code", "correlationId", "retryable"]);
  assert.equal(outcome.refusal.code, expected.code);
  assert.equal(JSON.stringify(outcome.refusal).includes(ATTACH_TOKEN), false);
  assert.equal(secretFree(JSON.stringify(outcome.refusal)), true);
  }
});

// AC-117 via the decision seam: an admitted gate with an incomplete probe
// refuses with the attach refusal (REALM_NOT_ACTIVE retryable, 0 bytes).
void test("Phase 71 pins: decideDesktopAttach probe-fail refuses REALM_NOT_ACTIVE", () => {
  const expected = refuseAttach(CORR);
  assert.equal(expected.code, "REALM_NOT_ACTIVE");
  for (const probe of [
    { attempts: [true, true, false], elapsedMs: 30000 },
    { attempts: [true, true], elapsedMs: 30000 },
    { attempts: [true, true, true], elapsedMs: 30001 },
  ] as const) {
    const outcome = decideDesktopAttach(ALLOW_GATE, {
      sessionId: "sess-desktop-probe",
      correlationId: CORR,
      token: ATTACH_TOKEN,
      admitted: true,
      machinePresent: false,
      attempts: [...probe.attempts],
      elapsedMs: probe.elapsedMs,
    });
    assert.ok(!outcome.ok);
    assert.equal(outcome.refusal.code, expected.code);
    assert.equal(outcome.refusal.retryable, true);
    assert.equal(outcome.refusal.correlationId, CORR);
    assert.deepEqual(Object.keys(outcome.refusal).sort(), ["code", "correlationId", "retryable"]);
  }
});

// AC-118/AC-124 via the decision seam: a complete probe with an admitted gate
// attaches, and the receipt carries the policy decision, the token hash
// (never the raw token), the probe-budget timeout, and the correlation id.
void test("Phase 71 pins: decideDesktopAttach allow path carries decision, hash, timeout and correlationId secret-free", () => {
  const tokenHash = tokenHashOf(ATTACH_TOKEN);
  assert.ok(tokenHash !== undefined && isTokenHash(tokenHash));
  const outcome = decideDesktopAttach(ALLOW_GATE, {
    sessionId: "sess-desktop-allow",
    correlationId: CORR,
    token: ATTACH_TOKEN,
    admitted: true,
    machinePresent: false,
    attempts: [true, true, true],
    elapsedMs: 30000,
    attachedAt: "2026-11-30T00:00:00.000Z",
  });
  assert.ok(outcome.ok);
  assert.equal(outcome.response.attached, true);
  assert.equal(outcome.response.policyDecision, DESKTOP_ATTACH_POLICY_DECISION);
  assert.equal(outcome.response.policyDecision, "allow");
  assert.equal(outcome.response.timeoutMs, DESKTOP_ATTACH_TIMEOUT_MS);
  assert.equal(outcome.response.timeoutMs, DESKTOP_PROBE_BUDGET.timeoutMs);
  assert.equal(outcome.response.correlationId, CORR);
  assert.equal(outcome.record.policyDecision, "allow");
  assert.equal(outcome.record.capabilityTokenHash, tokenHash);
  assert.equal(outcome.record.timeoutMs, DESKTOP_ATTACH_TIMEOUT_MS);
  assert.equal(outcome.record.correlationId, CORR);
  assert.equal(outcome.record.sessionId, "sess-desktop-allow");
  const responseText = JSON.stringify(outcome.response);
  const recordText = JSON.stringify(outcome.record);
  assert.equal(responseText.includes(ATTACH_TOKEN), false);
  assert.equal(recordText.includes(ATTACH_TOKEN), false);
  assert.equal(secretFree(responseText), true);
  assert.equal(secretFree(recordText), true);
  assert.equal(validateDesktopAttachRecord(outcome.record).ok, true);
});

// AC-117/AC-118/AC-120 end to end through the existing seams: create refuses
// the desktop image with the attach refusal code, the allow path attaches
// with the same probe rule, and the input refusal stays POLICY_DENIED.
void test("Phase 71 pins: create-refuses and attach-allows agree on AC-117/AC-118/AC-120 codes", () => {
  const config = driverConfig();
  const scope = refusalScope("ValidateSandboxCreate", () => undefined);
  const base = validSandbox();
  const desktop = validSandbox({
    ...(base.name === undefined ? {} : { name: base.name }),
    spec: { ...base.spec, template: { ...base.spec?.template, image: DESKTOP_PROOF_IMAGE } },
  });
  assert.equal(isDesktopImageRef(DESKTOP_PROOF_IMAGE), true);
  assert.throws(
    () => planCreate(desktop, config, scope),
    (error: unknown) => error instanceof RealmError && error.code === refuseAttach("pins:create").code,
  );
  assert.equal(attachProbeOk([true, true, true], 30000), true);
  const allowed = decideDesktopAttach(ALLOW_GATE, {
    sessionId: "sess-desktop-agree",
    correlationId: CORR,
    token: ATTACH_TOKEN,
    admitted: true,
    machinePresent: false,
    attempts: [true, true, true],
    elapsedMs: 30000,
    attachedAt: "2026-11-30T00:00:00.000Z",
  });
  assert.equal(allowed.ok, true);
  const deniedInput = refuseInput(CORR);
  const deniedAttach = decideDesktopAttach(DENY_GATE, {
    sessionId: "sess-desktop-agree",
    correlationId: CORR,
    token: undefined,
    admitted: true,
    machinePresent: false,
    attempts: [true, true, true],
    elapsedMs: 30000,
  });
  assert.ok(!deniedAttach.ok);
  assert.equal(deniedAttach.refusal.code, deniedInput.code);
  assert.equal(deniedAttach.refusal.code, "POLICY_DENIED");
});

// AC-117/AC-119 agreement through the existing seams: the doctor desktop item
// fails a desktop runtime image with the attach refusal code and names the
// disconnected admission and label the state answer serves.
void test("Phase 71 pins: doctor desktop labels agree with the state answer and the attach refusal", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "realm-desktop-pins-doctor-"));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const workspace = join(base, "workspace");
  const stateDir = join(base, "state");
  mkdirSync(workspace);
  mkdirSync(stateDir);
  chmodSync(stateDir, 0o700);
  const env = { PATH: base, HOME: "/root" };
  const runCommand = () => Promise.reject(Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
  const state = desktopState({ admitted: false, machinePresent: false }, CORR);
  assert.equal(state.admission, "refused-until-phase-71");
  assert.equal(state.label, "desktop disconnected");
  const desktopConfig: RuntimeConfig = { image: DESKTOP_PROOF_IMAGE, stateDir, workspaceRoot: workspace };
  const results = await runChecks({
    policyPath: join(base, "policy.json"),
    stateDir,
    env,
    runCommand,
    runtimeConfig: desktopConfig,
  });
  const item = results.find((result) => result.id === "desktop");
  assert.ok(item !== undefined, "doctor must report a desktop item");
  assert.equal(item.status, "fail");
  assert.ok(item.detail.includes(refuseAttach(CORR).code), `detail must name the attach refusal: ${item.detail}`);
  assert.ok(item.detail.includes(state.admission), `detail must name the admission: ${item.detail}`);
  assert.ok(item.detail.includes(state.label), `detail must name the label: ${item.detail}`);
});
