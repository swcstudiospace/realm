import { test } from "node:test";
import assert from "node:assert/strict";
import { execMachine, requestMachine } from "../../src/autonogrammer/session.js";
import type { MachineSessionHandle } from "../../src/autonogrammer/types.js";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import { decideMachineAllowed } from "../../src/host-context/gate.js";
import type { HostContextDecision } from "../../src/host-context/types.js";
import { applyQueuedInput } from "../../src/input/apply.js";
import { createInputQueue, enqueueInput } from "../../src/input/queue.js";
import type { DeviceInput, InputEvent } from "../../src/input/types.js";
import { dualHostStatus } from "../../src/status/machine-status.js";
import type { DualHostStatus } from "../../src/status/types.js";
import type { MachineInput } from "../../src/validate/machine-input.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const IMAGE = `ghcr.io/example/realm-agent@${DIGEST}`;
const SESSION_TIMEOUT_MS = 1_000;

function validInput(): MachineInput {
  return {
    image: IMAGE,
    workspace: "/srv/workspace",
    stateDir: "/var/lib/realm/state",
    cpu: 2,
    mem: 1024,
  };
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

// A controllable clock so queue wait and window expiry are deterministic.
function makeClock(startAt = 0): { now: () => number; advance: (ms: number) => void } {
  let current = startAt;
  return { now: () => current, advance: (ms: number) => { current += ms; } };
}

// The U1 decision from the real gate: a table host with the opt-in on.
function admittedDecision(): HostContextDecision {
  return decideMachineAllowed({ host: "omp" }, "1");
}

// The U1 decision from the real gate: an unlabelled session, machine-off.
function refusedDecision(): HostContextDecision {
  return decideMachineAllowed({ host: null }, undefined);
}

// A ready U6 status from a real lifecycle driven to ready.
function makeReadyHandle(clock = makeClock()): MachineSessionHandle {
  const handle = requestMachine(
    { host: "omp", optIn: "1", input: validInput(), timeoutMs: SESSION_TIMEOUT_MS },
    { reap: () => {}, now: clock.now },
  );
  handle.lifecycle.start();
  handle.lifecycle.markReady();
  return handle;
}

function readyStatus(handle: MachineSessionHandle): DualHostStatus {
  return dualHostStatus(true, handle.lifecycle.snapshot(), "omp");
}

const KEY_A: DeviceInput = { type: "key", keys: ["a"] };
const KEY_B: DeviceInput = { type: "key", keys: ["b"], pressed: false };
const MOUSE: DeviceInput = { type: "mouse", button: "left", x: 10, y: 20, modifiers: { shift: true } };

void test("enqueue assigns monotonic seq at enqueue and apply runs FIFO through the U4 execMachine runner (72)", () => {
  const clock = makeClock();
  const queue = createInputQueue({ cap: 10, timeoutMs: 100 }, clock.now);
  const first = queue.enqueue(KEY_A);
  const second = queue.enqueue(MOUSE);
  assert.equal(first.seq, 1);
  assert.equal(second.seq, 2);
  assert.equal(second.kind, "mouse");
  assert.equal(second.x, 10);
  assert.equal(second.y, 20);
  assert.deepEqual(second.modifiers, { shift: true });
  assert.equal(first.pressed, true);
  assert.equal("x" in first, false);
  // Seq is consumed at enqueue, not at apply: draining frees nothing of it.
  assert.deepEqual(queue.drain().map((event) => event.seq), [1, 2]);
  assert.equal(queue.enqueue(KEY_B).seq, 3);
  queue.clear();

  queue.enqueue(KEY_A);
  queue.enqueue(KEY_B);
  const handle = makeReadyHandle(clock);
  const applied: InputEvent[] = [];
  const results = applyQueuedInput(
    queue,
    (event) => execMachine(handle, () => applied.push(event)),
    { decision: admittedDecision(), status: readyStatus(handle), now: clock.now },
  );
  assert.deepEqual(applied.map((event) => [event.seq, event.kind, event.pressed]), [
    [4, "key", true],
    [5, "key", false],
  ]);
  assert.equal(results.length, 2);
  assert.equal(queue.size, 0);
});

void test("cap drops the oldest beyond cap, never throws, never grows past cap (72)", () => {
  const clock = makeClock();
  const queue = createInputQueue({ cap: 3, timeoutMs: 100 }, clock.now);
  for (let index = 0; index < 5; index += 1) {
    queue.enqueue({ type: "key", keys: [`k${String(index)}`] });
  }
  assert.equal(queue.size, 3);
  assert.deepEqual(queue.snapshot().map((event) => event.seq), [3, 4, 5]);
  // Exec applies at most cap events: the surviving window, in FIFO order.
  const applied: InputEvent[] = [];
  applyQueuedInput(queue, (event) => applied.push(event), {
    decision: admittedDecision(),
    status: dualHostStatus(true, { machineId: "machine-omp", state: "ready", failureCode: null }, "omp"),
    now: clock.now,
  });
  assert.deepEqual(applied.map((event) => event.seq), [3, 4, 5]);
  assert.equal(queue.size, 0);
});

void test("gate-false throws POLICY_DENIED before the queue with zero runner calls (72)", () => {
  const clock = makeClock();
  const queue = createInputQueue({ cap: 5, timeoutMs: 100 }, clock.now);
  // Gated enqueue refuses before touching the queue: no event, no seq spent.
  throwsWithCode(() => enqueueInput(queue, refusedDecision(), KEY_A), "POLICY_DENIED", false);
  assert.equal(queue.size, 0);
  assert.equal(queue.enqueue(KEY_A).seq, 1);
  // Apply with a false gate also refuses before dequeue, runner untouched.
  let runnerCalls = 0;
  throwsWithCode(
    () =>
      applyQueuedInput(
        queue,
        () => {
          runnerCalls += 1;
        },
        {
          decision: refusedDecision(),
          status: dualHostStatus(true, { machineId: "machine-omp", state: "ready", failureCode: null }, "omp"),
          now: clock.now,
        },
      ),
    "POLICY_DENIED",
    false,
  );
  assert.equal(runnerCalls, 0);
  assert.deepEqual(queue.snapshot().map((event) => event.seq), [1]);
});

void test("not ready throws REALM_NOT_ACTIVE with zero runner calls and an untouched queue (72)", () => {
  const clock = makeClock();
  const handle = requestMachine(
    { host: "omp", optIn: "1", input: validInput(), timeoutMs: SESSION_TIMEOUT_MS },
    { reap: () => {}, now: clock.now },
  );
  const queue = createInputQueue({ cap: 5, timeoutMs: 100 }, clock.now);
  queue.enqueue(KEY_A);
  const status = dualHostStatus(true, handle.lifecycle.snapshot(), "omp");
  assert.equal(status.machineState, "disabled");
  let runnerCalls = 0;
  throwsWithCode(
    () =>
      applyQueuedInput(
        queue,
        () => {
          runnerCalls += 1;
        },
        { decision: admittedDecision(), status, now: clock.now },
      ),
    "REALM_NOT_ACTIVE",
    true,
  );
  assert.equal(runnerCalls, 0);
  assert.deepEqual(queue.snapshot().map((event) => event.seq), [1]);
});

void test("queue wait past timeoutMs throws TOOL_TIMEOUT and drains partial (72)", () => {
  const clock = makeClock();
  const queue = createInputQueue({ cap: 10, timeoutMs: 100 }, clock.now);
  queue.enqueue(KEY_A);
  queue.enqueue(KEY_B);
  queue.enqueue(MOUSE);
  const applied: InputEvent[] = [];
  const status = dualHostStatus(true, { machineId: "machine-omp", state: "ready", failureCode: null }, "omp");
  // The runner advances the clock 60ms per event: the third event has
  // waited 120ms (>= the 100ms bound), so it is refused and stays queued.
  throwsWithCode(
    () =>
      applyQueuedInput(
        queue,
        (event) => {
          applied.push(event);
          clock.advance(60);
        },
        { decision: admittedDecision(), status, now: clock.now },
      ),
    "TOOL_TIMEOUT",
    true,
  );
  assert.deepEqual(applied.map((event) => event.seq), [1, 2]);
  assert.deepEqual(queue.snapshot().map((event) => event.seq), [3]);
});

void test("an event already waited past the bound is refused whole, TOOL_TIMEOUT retryable (72)", () => {
  const clock = makeClock();
  const queue = createInputQueue({ cap: 5, timeoutMs: 100 }, clock.now);
  queue.enqueue(KEY_A);
  clock.advance(100);
  let runnerCalls = 0;
  throwsWithCode(
    () =>
      applyQueuedInput(
        queue,
        () => {
          runnerCalls += 1;
        },
        {
          decision: admittedDecision(),
          status: dualHostStatus(true, { machineId: "machine-omp", state: "ready", failureCode: null }, "omp"),
          now: clock.now,
        },
      ),
    "TOOL_TIMEOUT",
    true,
  );
  assert.equal(runnerCalls, 0);
  assert.equal(queue.size, 1);
});

void test("malformed bounds and inputs fail closed with SCHEMA_INVALID (72)", () => {
  throwsWithCode(() => createInputQueue({ cap: 0, timeoutMs: 100 }), "SCHEMA_INVALID", false);
  throwsWithCode(() => createInputQueue({ cap: 3, timeoutMs: 0 }), "SCHEMA_INVALID", false);
  const clock = makeClock();
  const queue = createInputQueue({ cap: 3, timeoutMs: 100 }, clock.now);
  throwsWithCode(() => queue.enqueue({ type: "key", keys: [] }), "SCHEMA_INVALID", false);
  throwsWithCode(
    () => queue.enqueue({ type: "mouse", button: "left", x: Number.NaN, y: 0 }),
    "SCHEMA_INVALID",
    false,
  );
  assert.equal(queue.size, 0);
});
