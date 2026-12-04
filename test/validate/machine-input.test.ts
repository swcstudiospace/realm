import { test } from "node:test";
import assert from "node:assert/strict";
import { validateMachineInput, type MachineInput } from "../../src/validate/machine-input.js";

type MachineValidation = { ok: true; value: MachineInput } | { ok: false; code: "SCHEMA_INVALID" };

const DIGEST = `sha256:${"a".repeat(64)}`;
const IMAGE = `ghcr.io/example/realm-agent@${DIGEST}`;

function validInput(): Record<string, unknown> {
  return {
    image: IMAGE,
    workspace: "/srv/workspace",
    stateDir: "/var/lib/realm/state",
    cpu: 2,
    mem: 1024,
  };
}

// Every refusal is exactly one code: SCHEMA_INVALID, with no partial value.
function expectInvalid(result: MachineValidation): void {
  assert.deepEqual(result, { ok: false, code: "SCHEMA_INVALID" });
}

void test("a digest-pinned runtime image with canonical absolute roots passes (U5)", () => {
  const result = validateMachineInput(validInput());
  assert.deepEqual(result, { ok: true, value: validInput() });
});

void test("a desktop-variant image is SCHEMA_INVALID (U5)", () => {
  expectInvalid(validateMachineInput({ ...validInput(), image: `ghcr.io/example/realm-desktop@${DIGEST}` }));
});

void test("a tag-only image reference is SCHEMA_INVALID (U5)", () => {
  expectInvalid(validateMachineInput({ ...validInput(), image: "ghcr.io/example/realm-agent:1.2.3" }));
});

void test("a traversal workspace is SCHEMA_INVALID (U5)", () => {
  expectInvalid(validateMachineInput({ ...validInput(), workspace: "/srv/../etc/realm" }));
});

void test("a relative workspace is SCHEMA_INVALID (U5)", () => {
  expectInvalid(validateMachineInput({ ...validInput(), workspace: "srv/workspace" }));
});

void test("a credential path is SCHEMA_INVALID (U5)", () => {
  expectInvalid(validateMachineInput({ ...validInput(), workspace: "/home/user/.ssh" }));
  expectInvalid(validateMachineInput({ ...validInput(), stateDir: "/var/lib/realm/state/.env" }));
});

void test("an unknown key is SCHEMA_INVALID (U5)", () => {
  expectInvalid(validateMachineInput({ ...validInput(), network: "host" }));
});

void test("a non-positive or non-integer cpu/mem is SCHEMA_INVALID (U5)", () => {
  expectInvalid(validateMachineInput({ ...validInput(), cpu: 0 }));
  expectInvalid(validateMachineInput({ ...validInput(), mem: 1.5 }));
});

void test("caller-supplied bounds are enforced, and pass within bounds (U5)", () => {
  expectInvalid(validateMachineInput(validInput(), { maxCpu: 1 }));
  expectInvalid(validateMachineInput(validInput(), { maxMem: 512 }));
  const result = validateMachineInput(validInput(), { maxCpu: 4, maxMem: 2048 });
  assert.deepEqual(result, { ok: true, value: validInput() });
});

void test("a non-object input is SCHEMA_INVALID (U5)", () => {
  expectInvalid(validateMachineInput(null));
  expectInvalid(validateMachineInput("machine"));
  expectInvalid(validateMachineInput([validInput()]));
});
