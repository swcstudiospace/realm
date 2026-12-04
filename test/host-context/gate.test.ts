import { test } from "node:test";
import assert from "node:assert/strict";
import { decideMachineAllowed, logGateDecision, type ValidatedHostIdentity } from "../../src/host-context/gate.js";
import { RealmError } from "../../src/core/errors.js";

// A refusal is exactly one catalogue code thrown as a RealmError.
function throwsWithCode(action: () => unknown, code: "POLICY_DENIED" | "SCHEMA_INVALID"): void {
  assert.throws(action, (error: unknown) => error instanceof RealmError && error.code === code);
}

void test("an unlabelled identity is machine-off with reasonCode unlabelled, with or without the opt-in (U1)", () => {
  assert.deepEqual(decideMachineAllowed({ host: null }, "1"), { machineAllowed: false, reasonCode: "unlabelled" });
  assert.deepEqual(decideMachineAllowed({ host: null }, undefined), {
    machineAllowed: false,
    reasonCode: "unlabelled",
  });
  assert.deepEqual(decideMachineAllowed(undefined, "1"), { machineAllowed: false, reasonCode: "unlabelled" });
  assert.deepEqual(decideMachineAllowed({}, "1"), { machineAllowed: false, reasonCode: "unlabelled" });
});

void test("a forged host id outside the closed table, with the opt-in on, is POLICY_DENIED (U1)", () => {
  throwsWithCode(() => decideMachineAllowed({ host: "forged-host", kid: "kid-1", sessionId: "s-1" }, "1"), "POLICY_DENIED");
});

void test("a host not in the table with the opt-in off is machine-off with reasonCode unknown-host (U1)", () => {
  assert.deepEqual(decideMachineAllowed({ host: "unknown-host-id" }, "0"), {
    machineAllowed: false,
    reasonCode: "unknown-host",
  });
  assert.deepEqual(decideMachineAllowed({ host: "unknown-host-id" }, undefined), {
    machineAllowed: false,
    reasonCode: "unknown-host",
  });
});

void test("a table host with the opt-in 1 is admitted (U1)", () => {
  assert.deepEqual(decideMachineAllowed({ host: "omp", kid: "kid-1", sessionId: "s-1" }, "1"), {
    machineAllowed: true,
    reasonCode: "admitted",
  });
});

void test("a table host with the opt-in 0 is machine-off (U1)", () => {
  assert.deepEqual(decideMachineAllowed({ host: "omp" }, "0"), { machineAllowed: false, reasonCode: "unlabelled" });
  assert.deepEqual(decideMachineAllowed({ host: "omp" }, undefined), {
    machineAllowed: false,
    reasonCode: "unlabelled",
  });
  assert.deepEqual(decideMachineAllowed({ host: "omp" }, ""), { machineAllowed: false, reasonCode: "unlabelled" });
});

void test("an invalid opt-in value fails closed with SCHEMA_INVALID (U1)", () => {
  throwsWithCode(() => decideMachineAllowed({ host: "omp" }, "yes"), "SCHEMA_INVALID");
  throwsWithCode(() => decideMachineAllowed({ host: "omp" }, "true"), "SCHEMA_INVALID");
  throwsWithCode(() => decideMachineAllowed({ host: null }, "2"), "SCHEMA_INVALID");
});

void test("logGateDecision emits one line naming only host, session id, reason, opt-in and refusal class (U1)", () => {
  const lines: string[] = [];
  const decision = decideMachineAllowed({ host: "omp", sessionId: "s-1", refusalClass: "bad-mac" }, "1");
  const line = logGateDecision({ host: "omp", sessionId: "s-1", refusalClass: "bad-mac" }, decision, "1", (l) =>
    lines.push(l),
  );
  assert.deepEqual(lines, [line]);
  assert.equal(line, "host=omp sessionId=s-1 reason=admitted optIn=on refusalClass=bad-mac");
});

void test("logGateDecision names no token, key or payload values (U1)", () => {
  const decision = decideMachineAllowed({ host: "omp", sessionId: "s-1" }, "1");
  const smuggled = {
    host: "omp",
    sessionId: "s-1",
    kid: "kid-1",
    token: "TOKEN-VALUE-123",
    key: "KEY-VALUE-456",
    payload: "PAYLOAD-VALUE-789",
  } as unknown as ValidatedHostIdentity;
  const line = logGateDecision(smuggled, decision, "1");
  assert.ok(!line.includes("TOKEN-VALUE-123"), "line must not carry the token value");
  assert.ok(!line.includes("KEY-VALUE-456"), "line must not carry the key value");
  assert.ok(!line.includes("PAYLOAD-VALUE-789"), "line must not carry the payload value");
  assert.ok(!line.includes("kid-1"), "line must not carry the kid either: only the five allowed fields");
});

void test("logGateDecision reports unknowns rather than absent fields (U1)", () => {
  const line = logGateDecision(null, { machineAllowed: false, reasonCode: "unlabelled" }, undefined);
  assert.equal(line, "host=unknown sessionId=unknown reason=unlabelled optIn=off refusalClass=unknown");
});
