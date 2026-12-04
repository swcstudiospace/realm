import { test } from "node:test";
import assert from "node:assert/strict";
import { unavailableMachineDiagnostic } from "../../src/autonogrammer/diagnostics.js";
import {
  attachMachine,
  execMachine,
  requestMachine,
  teardownMachine,
} from "../../src/autonogrammer/session.js";
import type {
  MachineSessionHandle,
  MachineSessionOptions,
  MachineSessionRequest,
} from "../../src/autonogrammer/types.js";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import { TEARDOWN_TIMEOUT_MS } from "../../src/machine/bounds.js";
import type { MachineInput } from "../../src/validate/machine-input.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const IMAGE = `ghcr.io/example/realm-agent@${DIGEST}`;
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

// A refusal is exactly one catalogue code thrown as a RealmError; also check
// the retryable flag pinned in src/core/errors.ts for that code.
function throwsWithCode(action: () => unknown, code: ErrorCode, retryable: boolean): void {
  assert.throws(
    action,
    (error: unknown) =>
      error instanceof RealmError && error.code === code && error.retryable === retryable,
  );
}

// A controllable clock so window expiry is deterministic (the lifecycle-test
// pattern).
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

function makeReadyHandle(clock = makeClock(), reap: (machineId: string) => void = () => {}): MachineSessionHandle {
  const handle = makeHandle(clock, reap);
  handle.lifecycle.start();
  handle.lifecycle.markReady();
  return handle;
}

void test("gate-false throws REALM_NOT_ACTIVE retryable with 0 commands and no handle (U4)", () => {
  const reaped: string[] = [];
  throwsWithCode(
    () =>
      requestMachine(admittedRequest({ host: "unlabelled" }), {
        reap: (machineId) => {
          reaped.push(machineId);
        },
      }),
    "REALM_NOT_ACTIVE",
    true,
  );
  assert.deepEqual(reaped, []);
  assert.deepEqual(unavailableMachineDiagnostic("machine not admitted: unlabelled", true), {
    code: "REALM_NOT_ACTIVE",
    reason: "machine not admitted: unlabelled",
    retryable: true,
  });
});

void test("a table host without the opt-in is machine-off: REALM_NOT_ACTIVE retryable (U4)", () => {
  throwsWithCode(
    () => requestMachine(admittedRequest({ optIn: undefined }), { reap: () => {} }),
    "REALM_NOT_ACTIVE",
    true,
  );
  assert.deepEqual(unavailableMachineDiagnostic("machine not admitted: unlabelled", true), {
    code: "REALM_NOT_ACTIVE",
    reason: "machine not admitted: unlabelled",
    retryable: true,
  });
});

void test("an invalid machine input throws SCHEMA_INVALID first, before the gate (U4)", () => {
  let reaped = 0;
  const badInput = { ...validInput(), cpu: 0 } as unknown as MachineInput;
  // The host is unlabelled too: SCHEMA_INVALID (not REALM_NOT_ACTIVE) proves
  // validateMachineInput ran before decideMachineAllowed.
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

void test("a valid admitted request returns a handle and markStarting is allowed (U4)", () => {
  const clock = makeClock();
  const handle = makeHandle(clock);
  assert.equal(handle.machineId, "machine-omp");
  assert.deepEqual(handle.input, validInput());
  assert.equal(handle.timeoutMs, TIMEOUT_MS);
  assert.equal(handle.lifecycle.current, "disabled");
  // requestMachine never starts the container: starting is the caller's
  // start step on the lifecycle.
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

void test("attachMachine before ready throws REALM_NOT_ACTIVE retryable (U4)", () => {
  throwsWithCode(() => attachMachine(makeHandle()), "REALM_NOT_ACTIVE", true);
  const starting = makeHandle();
  starting.lifecycle.start();
  throwsWithCode(() => attachMachine(starting), "REALM_NOT_ACTIVE", true);
});

void test("execMachine on a ready machine runs the closure with the validated input (U4)", () => {
  const clock = makeClock();
  const handle = makeReadyHandle(clock);
  let seen: MachineInput | undefined;
  const result = execMachine(
    handle,
    (input) => {
      seen = input;
      return "exec-value";
    },
    clock.now,
  );
  assert.deepEqual(seen, validInput());
  assert.deepEqual(result, { ok: true, value: "exec-value" });
});

void test("execMachine before ready throws REALM_NOT_ACTIVE and the runner never runs (U4)", () => {
  const clock = makeClock();
  const handle = makeHandle(clock);
  let calls = 0;
  throwsWithCode(
    () =>
      execMachine(
        handle,
        () => {
          calls += 1;
          return "never";
        },
        clock.now,
      ),
    "REALM_NOT_ACTIVE",
    true,
  );
  assert.equal(calls, 0);
});

void test("execMachine timeout returns the diagnostic retryable-false naming the window (U4)", () => {
  const clock = makeClock();
  const handle = makeReadyHandle(clock);
  let calls = 0;
  const result = execMachine(
    handle,
    () => {
      calls += 1;
      clock.advance(TIMEOUT_MS);
      return "discarded";
    },
    clock.now,
  );
  assert.equal(calls, 1);
  assert.deepEqual(result, {
    ok: false,
    code: "REALM_NOT_ACTIVE",
    reason: `machine exec exceeded the ${String(TIMEOUT_MS)}ms window`,
    retryable: false,
  });
  // The exec timeout leaves the lifecycle untouched: still ready.
  assert.equal(handle.lifecycle.current, "ready");
});

void test("execMachine just inside the window succeeds (U4)", () => {
  const clock = makeClock();
  const handle = makeReadyHandle(clock);
  const result = execMachine(
    handle,
    () => {
      clock.advance(TIMEOUT_MS - 1);
      return "inside";
    },
    clock.now,
  );
  assert.deepEqual(result, { ok: true, value: "inside" });
});

void test("teardown reaps the tree before stopping -> stopped commits (U4)", () => {
  const clock = makeClock();
  const statesAtReap: string[] = [];
  const handleHolder: { current: MachineSessionHandle | undefined } = {
    current: undefined,
  };
  const reap = (): void => {
    statesAtReap.push(handleHolder.current?.lifecycle.current as string);
  };
  const handle = makeReadyHandle(clock, reap);
  handleHolder.current = handle;
  assert.deepEqual(teardownMachine(handle), {
    machineId: "machine-omp",
    state: "stopped",
    failureCode: null,
  });
  assert.deepEqual(statesAtReap, ["stopping"]);
  assert.equal(handle.lifecycle.current, "stopped");
});

void test("teardown expiry stays in stopping with REALM_STOPPING, reap never run (U4)", () => {
  const clock = makeClock();
  let reaps = 0;
  const handle = makeReadyHandle(clock, () => {
    reaps += 1;
  });
  handle.lifecycle.beginStop();
  clock.advance(TEARDOWN_TIMEOUT_MS + 1);
  throwsWithCode(() => teardownMachine(handle), "REALM_STOPPING", false);
  assert.equal(handle.lifecycle.current, "stopping");
  assert.equal(reaps, 0);
});

void test("construction without a reap callback still fails closed with SCHEMA_INVALID through requestMachine (U4)", () => {
  throwsWithCode(
    () => requestMachine(admittedRequest(), {} as unknown as MachineSessionOptions),
    "SCHEMA_INVALID",
    false,
  );
  throwsWithCode(
    () => requestMachine(admittedRequest(), undefined as unknown as MachineSessionOptions),
    "SCHEMA_INVALID",
    false,
  );
});

void test("unavailableMachineDiagnostic is the one frozen shape (U4)", () => {
  const diagnostic = unavailableMachineDiagnostic("machine not admitted: unknown-host", true);
  assert.deepEqual(diagnostic, {
    code: "REALM_NOT_ACTIVE",
    reason: "machine not admitted: unknown-host",
    retryable: true,
  });
  assert.ok(Object.isFrozen(diagnostic));
  assert.deepEqual(diagnostic, unavailableMachineDiagnostic("machine not admitted: unknown-host", true));
});

void test("teardown is idempotent and per-instance: other sessions are untouched (U4)", () => {
  let reaps = 0;
  const first = makeReadyHandle(makeClock(), () => {
    reaps += 1;
  });
  const second = makeReadyHandle(makeClock());
  assert.equal(teardownMachine(first).state, "stopped");
  assert.equal(teardownMachine(first).state, "stopped");
  assert.equal(reaps, 1);
  assert.equal(second.lifecycle.current, "ready");
  assert.equal(attachMachine(second).state, "ready");
});
