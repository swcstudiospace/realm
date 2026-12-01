// Unit tests for the desktop-attach backend (T310c slices E/F; API-DesktopAttach
// 1.0.0, C16 `SC-DesktopAttach`). Pure: every probe result is supplied, so
// these tests prove the refusal/state/probe/record rules, not the seams.
// Each test pins 1 acceptance criterion (AC-117..AC-120, AC-124) or 1 C16 rule.

import assert from "node:assert/strict";
import { test } from "node:test";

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
