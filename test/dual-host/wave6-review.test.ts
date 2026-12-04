import assert from "node:assert/strict";
import { test } from "node:test";
import {
  attachMachine,
  execMachine,
  requestMachine,
  teardownMachine,
  type MachineSessionHandle,
  type MachineSessionRequest,
} from "../../src/autonogrammer/session.js";
import { unavailableMachineDiagnostic } from "../../src/autonogrammer/diagnostics.js";
import { decideMachineAllowed, logGateDecision } from "../../src/host-context/gate.js";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import { MachineLifecycle } from "../../src/machine/lifecycle.js";
import { proveDormantLoad } from "../../src/omp/dormant.js";
import type { DormantLoadProof } from "../../src/omp/dormant-types.js";
import { dualHostStatus } from "../../src/status/machine-status.js";
import { validateMachineInput, type MachineInput } from "../../src/validate/machine-input.js";

/**
 * Wave 6 cross-unit acceptance suite (SPE-42376, n7 Step 6): the REVIEW +
 * acceptance layer over U1..U6. Companion to the per-unit U7 files
 * (test/host-context/gate.test.ts, test/machine/lifecycle.test.ts,
 * test/omp/dormant.test.ts, test/autonogrammer/session.test.ts,
 * test/validate/machine-input.test.ts, test/status/machine-status.test.ts),
 * which prove each unit's own frozen interface in isolation. This file
 * proves the cross-unit facts the n4 two-gate sequence and the n4
 * Omp-first -> Autonogrammer -> failure-mode order require: G1
 * import-closure dormancy over the CURRENT src/omp/extension.ts import
 * list, G2 Omp cold-load semantics, machine-side ordering, and the
 * bounded fail-closed failure.
 *
 * Test-to-check map (n4 check / gate -> n1 AC):
 *
 * | #  | Test (short name)              | n4 check / gate | n1 AC    |
 * |----|-------------------------------|-----------------|----------|
 * | 1  | G1 literal closure proves dormant | O3 / G1 (stage 6 step 1) | AC-1 |
 * | 2  | G1 closure via provider function | O3 / G1        | AC-1     |
 * | 3  | G1 machine edges fail closed    | O3 gate refusal + A7 | AC-9 |
 * | 4  | G2 dormant cold-load + machine-off gate | O4, O5, O7 / G2 | AC-1, AC-4 |
 * | 5  | G2 machine-off decision logged  | O5 / G2        | AC-4, AC-12 |
 * | 6  | invalid opt-in is SCHEMA_INVALID | O2 + A7        | AC-2, AC-9 |
 * | 7  | gate-false request refuses, 0 commands | A1 + A3 | AC-3, AC-4 |
 * | 8  | admitted request constructs only | A1 + A3        | AC-4, AC-5 |
 * | 9  | attach/exec before ready refuse | A3             | AC-5     |
 * | 10 | start-window expiry fails closed, bounded | A6 | AC-8, AC-9 |
 * | 11 | validate-first: bad input refuses before gate | A7 + O2 | AC-9, AC-11 |
 * | 12 | sequence: Omp-first -> Autonogrammer -> failure-mode | n4 step 6 sequence | AC-1..AC-12 |
 *
 * Hermeticity: the import closure below is a LITERAL copied from the
 * current src/omp/extension.ts import list (the module specifiers of
 * the imports at src/omp/extension.ts:19-41), never read from the file
 * at test time, so the suite stays independent of the file it describes
 * (the per-unit convention in test/omp/dormant.test.ts). Every clock is
 * an injected `now` starting at 0 and advanced explicitly; there is no
 * live lock, no network, no sleep, and no environment access. All
 * assertions run against the public APIs of U1..U6 only.
 */

// The current src/omp/extension.ts import list, copied literally (module
// specifiers in source order, src/omp/extension.ts:19-41). Never read
// from the file at test time.
const EXTENSION_IMPORTS: readonly string[] = [
  "../daemon/launch.js",
  "node:url",
  "../daemon/client.js",
  "../daemon/channel.js",
  "../runtime/host-paths.js",
  "../session/paths.js",
  "../core/errors.js",
  "../core/package-version.js",
  "../host/attach.js",
  "../host/boot.js",
  "../host/boot-observer.js",
  "../host/manifest.js",
  "../observe/ids.js",
  "../observe/logger.js",
  "../observe/log-file.js",
  "./plugin.js",
];

const DORMANT_PROOF: DormantLoadProof = { machineImports: [], machineLatencyMs: 0, attachServed: true };

const DIGEST = `sha256:${"a".repeat(64)}`;
const IMAGE = `ghcr.io/example/realm-agent@${DIGEST}`;
const DESKTOP_IMAGE = `ghcr.io/example/realm-desktop@${DIGEST}`;
const TIMEOUT_MS = 1_000;

function validInput(): MachineInput {
  return {
    image: IMAGE,
    workspace: "/srv/workspace",
    stateDir: "/var/lib/realm/state",
    cpu: 2,
    mem: 1024,
  };
}

function admittedRequest(overrides: Partial<MachineSessionRequest> = {}): MachineSessionRequest {
  return { host: "omp", optIn: "1", input: validInput(), timeoutMs: TIMEOUT_MS, ...overrides };
}

// A refusal is exactly one catalogue code thrown as a RealmError; also
// check the retryable flag pinned in src/core/errors.ts for that code.
function throwsWithCode(action: () => unknown, code: ErrorCode, retryable: boolean): void {
  assert.throws(
    action,
    (error: unknown) =>
      error instanceof RealmError && error.code === code && error.retryable === retryable,
  );
}

// A controllable clock so window expiry is deterministic (the
// lifecycle-test pattern).
function makeClock(startAt = 0): { now: () => number; advance: (ms: number) => void } {
  let current = startAt;
  return { now: () => current, advance: (ms: number) => { current += ms; } };
}

function makeHandle(
  clock = makeClock(),
  reap: (machineId: string) => void = () => {},
): MachineSessionHandle {
  return requestMachine(admittedRequest(), { reap, now: clock.now });
}

function isPolicyDeniedNaming(swallowed: unknown, named: string): boolean {
  return (
    swallowed instanceof RealmError &&
    swallowed.code === "POLICY_DENIED" &&
    !swallowed.retryable &&
    swallowed.causeCode === undefined &&
    swallowed.message.includes(named)
  );
}

void test("G1: the literal current extension import list proves dormant with zero machine edges", () => {
  const proof = proveDormantLoad(EXTENSION_IMPORTS);
  assert.deepEqual(proof, DORMANT_PROOF);
  assert.deepEqual(proof.machineImports, []);
});

void test("G1: the same closure via a provider function proves the same dormancy", () => {
  assert.deepEqual(proveDormantLoad(() => EXTENSION_IMPORTS), DORMANT_PROOF);
});

void test("G1: a machine or autonogrammer edge in the closure fails closed naming the import", () => {
  assert.throws(
    () => proveDormantLoad([...EXTENSION_IMPORTS, "src/machine/lifecycle.ts"]),
    (error: unknown) => isPolicyDeniedNaming(error, "src/machine/lifecycle.ts"),
  );
  assert.throws(
    () => proveDormantLoad([...EXTENSION_IMPORTS, "src/autonogrammer/session.ts"]),
    (error: unknown) => isPolicyDeniedNaming(error, "src/autonogrammer/session.ts"),
  );
});

void test("G2: the dormant proof carries attach and zero latency, and a table host with opt-in off is machine-off", () => {
  const proof = proveDormantLoad(EXTENSION_IMPORTS);
  assert.equal(proof.attachServed, true);
  assert.equal(proof.machineLatencyMs, 0);
  assert.deepEqual(proof.machineImports, []);
  assert.deepEqual(decideMachineAllowed({ host: "omp", sessionId: "s-1" }, undefined), {
    machineAllowed: false,
    reasonCode: "unlabelled",
  });
  assert.deepEqual(decideMachineAllowed({ host: "omp", sessionId: "s-1" }, "0"), {
    machineAllowed: false,
    reasonCode: "unlabelled",
  });
  assert.deepEqual(dualHostStatus(true, null, "omp"), {
    realmActive: true,
    machineState: "disabled",
    hostId: "omp",
  });
});

void test("G2: the machine-off decision is logged as one allowlisted line", () => {
  const identity = { host: "omp", sessionId: "s-1" };
  const decision = decideMachineAllowed(identity, undefined);
  const lines: string[] = [];
  const line = logGateDecision(identity, decision, undefined, (l) => {
    lines.push(l);
  });
  assert.deepEqual(lines, [line]);
  assert.equal(line, "host=omp sessionId=s-1 reason=unlabelled optIn=off refusalClass=unknown");
});

void test("invalid opt-in fails closed with SCHEMA_INVALID at the gate and through the session path", () => {
  throwsWithCode(() => decideMachineAllowed({ host: "omp" }, "yes"), "SCHEMA_INVALID", false);
  throwsWithCode(() => decideMachineAllowed({ host: null }, "2"), "SCHEMA_INVALID", false);
  let reaped = 0;
  throwsWithCode(
    () =>
      requestMachine(admittedRequest({ optIn: "yes" }), {
        reap: () => {
          reaped += 1;
        },
      }),
    "SCHEMA_INVALID",
    false,
  );
  assert.equal(reaped, 0);
});

void test("gate-false requestMachine refuses REALM_NOT_ACTIVE retryable with 0 commands and no handle", () => {
  let reaped = 0;
  throwsWithCode(
    () =>
      requestMachine(admittedRequest({ host: "unlabelled" }), {
        reap: () => {
          reaped += 1;
        },
      }),
    "REALM_NOT_ACTIVE",
    true,
  );
  assert.equal(reaped, 0);
  assert.deepEqual(unavailableMachineDiagnostic("machine not admitted: unlabelled", true), {
    code: "REALM_NOT_ACTIVE",
    reason: "machine not admitted: unlabelled",
    retryable: true,
  });
});

void test("admitted requestMachine constructs only: the lifecycle is disabled until the caller starts it", () => {
  const clock = makeClock();
  const handle = makeHandle(clock);
  assert.ok(handle.lifecycle instanceof MachineLifecycle);
  assert.equal(handle.machineId, "machine-omp");
  assert.deepEqual(handle.input, validInput());
  assert.equal(handle.timeoutMs, TIMEOUT_MS);
  assert.equal(handle.lifecycle.current, "disabled");
  handle.lifecycle.start();
  assert.equal(handle.lifecycle.current, "starting");
  handle.lifecycle.markReady();
  assert.equal(handle.lifecycle.current, "ready");
  assert.deepEqual(attachMachine(handle), {
    machineId: "machine-omp",
    state: "ready",
    failureCode: null,
  });
});

void test("attach and exec before ready refuse REALM_NOT_ACTIVE retryable and the runner never runs", () => {
  const disabled = makeHandle();
  throwsWithCode(() => attachMachine(disabled), "REALM_NOT_ACTIVE", true);
  let commands = 0;
  throwsWithCode(
    () =>
      execMachine(disabled, () => {
        commands += 1;
        return "value";
      }),
    "REALM_NOT_ACTIVE",
    true,
  );
  const starting = makeHandle();
  starting.lifecycle.start();
  throwsWithCode(() => attachMachine(starting), "REALM_NOT_ACTIVE", true);
  assert.equal(commands, 0);
});

void test("start-window expiry fails closed: REALM_NOT_ACTIVE, 0 commands, bounded teardown to stopped", () => {
  const clock = makeClock();
  const reaped: string[] = [];
  const handle = requestMachine(admittedRequest(), {
    reap: (machineId) => {
      reaped.push(machineId);
    },
    now: clock.now,
  });
  handle.lifecycle.start();
  clock.advance(TIMEOUT_MS);
  throwsWithCode(() => handle.lifecycle.markReady(), "REALM_NOT_ACTIVE", true);
  assert.equal(handle.lifecycle.current, "failed-to-start");
  assert.deepEqual(handle.lifecycle.snapshot(), {
    machineId: "machine-omp",
    state: "failed-to-start",
    failureCode: "REALM_NOT_ACTIVE",
  });
  throwsWithCode(() => attachMachine(handle), "REALM_NOT_ACTIVE", true);
  let commands = 0;
  throwsWithCode(
    () =>
      execMachine(handle, () => {
        commands += 1;
        return "value";
      }),
    "REALM_NOT_ACTIVE",
    true,
  );
  assert.equal(commands, 0);
  assert.deepEqual(dualHostStatus(true, handle.lifecycle.snapshot(), "omp"), {
    realmActive: true,
    machineState: "failed-to-start",
    hostId: "omp",
  });
  assert.deepEqual(teardownMachine(handle), {
    machineId: "machine-omp",
    state: "stopped",
    failureCode: "REALM_NOT_ACTIVE",
  });
  assert.deepEqual(reaped, ["machine-omp"]);
});

void test("validate-first: a desktop-variant image refuses SCHEMA_INVALID before the gate, with no partial state", () => {
  assert.deepEqual(validateMachineInput(validInput()), { ok: true, value: validInput() });
  assert.deepEqual(validateMachineInput({ ...validInput(), image: DESKTOP_IMAGE }), {
    ok: false,
    code: "SCHEMA_INVALID",
  });
  let reaped = 0;
  const badInput = { ...validInput(), image: DESKTOP_IMAGE } as unknown as MachineInput;
  throwsWithCode(
    () =>
      requestMachine(admittedRequest({ host: "unlabelled", input: badInput }), {
        reap: () => {
          reaped += 1;
        },
      }),
    "SCHEMA_INVALID",
    false,
  );
  assert.equal(reaped, 0);
});

void test("sequence: omp-first then autonogrammer then failure-mode", async (t) => {
  const order: string[] = [];
  await t.test("1 omp-first: dormant load with machine-off gate and disabled status", () => {
    order.push("omp");
    const proof = proveDormantLoad(EXTENSION_IMPORTS);
    assert.equal(proof.attachServed, true);
    assert.equal(proof.machineLatencyMs, 0);
    assert.deepEqual(decideMachineAllowed({ host: "omp" }, undefined), {
      machineAllowed: false,
      reasonCode: "unlabelled",
    });
    assert.deepEqual(dualHostStatus(true, null, "omp"), {
      realmActive: true,
      machineState: "disabled",
      hostId: "omp",
    });
  });
  await t.test("2 autonogrammer: construct-only handle, ready before exec serves the command", () => {
    order.push("autonogrammer");
    const clock = makeClock();
    const handle = makeHandle(clock);
    assert.equal(handle.lifecycle.current, "disabled");
    handle.lifecycle.start();
    handle.lifecycle.markReady();
    let commands = 0;
    assert.deepEqual(
      execMachine(handle, (input) => {
        commands += 1;
        assert.deepEqual(input, validInput());
        return "exec-value";
      }),
      { ok: true, value: "exec-value" },
    );
    assert.equal(commands, 1);
    assert.deepEqual(dualHostStatus(true, attachMachine(handle), "omp"), {
      realmActive: true,
      machineState: "ready",
      hostId: "omp",
    });
  });
  await t.test("3 failure-mode: start-window expiry refuses closed with 0 commands", () => {
    order.push("failure-mode");
    const clock = makeClock();
    const handle = makeHandle(clock);
    handle.lifecycle.start();
    clock.advance(TIMEOUT_MS);
    throwsWithCode(() => handle.lifecycle.markReady(), "REALM_NOT_ACTIVE", true);
    assert.equal(handle.lifecycle.current, "failed-to-start");
    let commands = 0;
    throwsWithCode(
      () =>
        execMachine(handle, () => {
          commands += 1;
          return "value";
        }),
      "REALM_NOT_ACTIVE",
      true,
    );
    assert.equal(commands, 0);
  });
  assert.deepEqual(order, ["omp", "autonogrammer", "failure-mode"]);
});
