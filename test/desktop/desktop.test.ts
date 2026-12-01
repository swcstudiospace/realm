// Hermetic join tests for the Phase 73 desktop tools (SPE-41497): the
// MCP contract (screenshot, input injection, app launch) round-trips
// through the dispatcher-independent wrappers in src/desktop/tools.ts
// over the U4 session path and the Phase 72 queue/apply, with one
// audit-shaped record per call through the injected sink. No live lock,
// no network, no spawn: every actuation runs through a spy runner, and
// a fake frame is never produced — an unavailable screenshot carries
// the U4 REALM_NOT_ACTIVE diagnostic shape.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fetchScreenshot, injectInput, launchApp } from "../../src/desktop/tools.js";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import { createInputQueue } from "../../src/input/queue.js";
import type { DeviceInput, InputEvent } from "../../src/input/types.js";
import type { DualHostStatus } from "../../src/status/types.js";
import type { MachineInput } from "../../src/validate/machine-input.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const IMAGE = `ghcr.io/example/realm-agent@${DIGEST}`;
const SESSION_TIMEOUT_MS = 1_000;

type DesktopSession = Parameters<typeof fetchScreenshot>[0];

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

// A controllable clock so the U4 session window stays deterministic.
function makeClock(startAt = 0): { now: () => number; advance: (ms: number) => void } {
  let current = startAt;
  return { now: () => current, advance: (ms: number) => { current += ms; } };
}

interface Harness {
  readonly session: DesktopSession;
  readonly audit: readonly { tool: string; sessionId: string; code: string; ts: number }[];
  readonly reaped: () => number;
  readonly clock: { now: () => number; advance: (ms: number) => void };
}

// An admitted session (table host omp with the opt-in on) with an
// injected audit sink and a reap spy proving teardown ran once.
function makeHarness(): Harness {
  const clock = makeClock();
  const audit: { tool: string; sessionId: string; code: string; ts: number }[] = [];
  let reaped = 0;
  const session: DesktopSession = {
    request: { host: "omp", optIn: "1", input: validInput(), timeoutMs: SESSION_TIMEOUT_MS },
    options: { reap: () => { reaped += 1; }, now: clock.now },
    audit: (record) => { audit.push({ ...record }); },
  };
  return { session, audit, reaped: () => reaped, clock };
}

// The unreachable-frame bytes of the ready round-trip: a fixed PNG-signature
// octet stream. Only its hash and the runner's geometry are asserted.
const FRAME_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
// The discriminant read through a function, so the branch guard below
// compares a typed union value instead of the literal the assert narrowed.
function stateOfScreenshot(result: { readonly state: "ready" | "unavailable" }): "ready" | "unavailable" {
  return result.state;
}

void test("screenshot unavailable shape without a runner — diagnostic, never a fake frame (73)", () => {
  const harness = makeHarness();
  const result = fetchScreenshot(harness.session);
  const expectedState: "ready" | "unavailable" = "unavailable";
  const state = stateOfScreenshot(result);
  assert.equal(result.state, expectedState);
  if (state !== "unavailable") {
    throw new Error("expected the unavailable branch");
  }
  assert.equal(result.code, "REALM_NOT_ACTIVE");
  assert.equal(typeof result.reason, "string");
  assert.equal(result.retryable, true);
  assert.equal("image" in result, false);
  assert.equal(harness.reaped(), 1);
  assert.equal(harness.audit.length, 1);
  assert.equal(harness.audit[0]?.tool, "fetchScreenshot");
  assert.equal(harness.audit[0].sessionId, "machine-omp");
  assert.equal(harness.audit[0].code, "REALM_NOT_ACTIVE");
  assert.equal(typeof harness.audit[0].ts, "number");
});

void test("screenshot unavailable shape on exec expiry — the expired window is named (73)", () => {
  const harness = makeHarness();
  const result = fetchScreenshot(harness.session, () => {
    harness.clock.advance(SESSION_TIMEOUT_MS);
    return { bytes: FRAME_BYTES, width: 1024, height: 768, format: "png" as const };
  });
  const expectedState: "ready" | "unavailable" = "unavailable";
  const state = stateOfScreenshot(result);
  assert.equal(result.state, expectedState);
  if (state !== "unavailable") {
    throw new Error("expected the unavailable branch");
  }
  assert.equal(result.code, "REALM_NOT_ACTIVE");
  assert.equal(result.retryable, false);
  assert.match(result.reason, /1000ms/);
  assert.equal(harness.reaped(), 1);
});

void test("screenshot ready round-trip — descriptor hash and width, never pixels (73)", () => {
  const harness = makeHarness();
  let seenImage: string | undefined;
  const result = fetchScreenshot(harness.session, (input) => {
    seenImage = input.image;
    return { bytes: FRAME_BYTES, width: 1024, height: 768, format: "png" as const };
  });
  assert.equal(seenImage, IMAGE);
  const expectedState: "ready" | "unavailable" = "ready";
  const state = stateOfScreenshot(result);
  assert.equal(result.state, expectedState);
  if (state !== "ready") {
    throw new Error("expected the ready branch");
  }
  assert.equal(result.image.width, 1024);
  assert.equal(result.image.height, 768);
  assert.equal(result.image.format, "png");
  assert.equal(result.image.area, 1024 * 768);
  assert.equal(result.image.hash, createHash("sha256").update(FRAME_BYTES).digest("hex"));
  assert.equal("truncated" in result.image, false);
  assert.equal(harness.reaped(), 1);
  assert.equal(harness.audit.length, 1);
  assert.equal(harness.audit[0]?.code, "ok");
});

void test("screenshot malformed runner capture fails closed with SCHEMA_INVALID (73)", () => {
  const harness = makeHarness();
  throwsWithCode(
    () => fetchScreenshot(harness.session, () => ({ bytes: FRAME_BYTES, width: 0, height: 768, format: "png" as const })),
    "SCHEMA_INVALID",
    false,
  );
  assert.equal(harness.reaped(), 1);
  assert.equal(harness.audit.length, 1);
  assert.equal(harness.audit[0]?.code, "SCHEMA_INVALID");
});

void test("gate-false screenshot throws REALM_NOT_ACTIVE before the runner, both layers (73)", () => {
  const harness = makeHarness();
  let runnerCalls = 0;
  const session: DesktopSession = {
    request: { host: "unlabelled", optIn: undefined, input: validInput(), timeoutMs: SESSION_TIMEOUT_MS },
    options: harness.session.options,
    ...(harness.session.audit ? { audit: harness.session.audit } : {}),
  };
  throwsWithCode(
    () => fetchScreenshot(session, () => {
      runnerCalls += 1;
      return { bytes: FRAME_BYTES, width: 1024, height: 768, format: "png" as const };
    }),
    "REALM_NOT_ACTIVE",
    true,
  );
  assert.equal(runnerCalls, 0);
  assert.equal(harness.audit.length, 1);
  assert.equal(harness.audit[0]?.code, "REALM_NOT_ACTIVE");
});

const KEY_A: DeviceInput = { type: "key", keys: ["a"] };
const KEY_B: DeviceInput = { type: "key", keys: ["b"], pressed: false };

void test("input round-trips through queue then exec in seq order (73)", () => {
  const harness = makeHarness();
  const queue = createInputQueue({ cap: 10, timeoutMs: 100 }, harness.clock.now);
  queue.enqueue(KEY_A);
  queue.enqueue(KEY_B);
  const seen: InputEvent[] = [];
  const result = injectInput(harness.session, { type: "key", keys: ["c"] }, {
    queue,
    runner: (event) => { seen.push(event); return `applied:${String(event.seq)}`; },
  });
  assert.equal(result.event.seq, 3);
  assert.deepEqual(seen.map((event) => event.seq), [1, 2, 3]);
  assert.deepEqual(result.applied, ["applied:1", "applied:2", "applied:3"]);
  assert.equal(queue.size, 0);
  assert.equal(harness.reaped(), 1);
  assert.equal(harness.audit.length, 1);
  assert.equal(harness.audit[0]?.tool, "injectInput");
  assert.equal(harness.audit[0].code, "ok");
});

void test("input seq stays monotonic across calls sharing a queue (73)", () => {
  const harness = makeHarness();
  const queue = createInputQueue({ cap: 10, timeoutMs: SESSION_TIMEOUT_MS }, harness.clock.now);
  const first = injectInput(harness.session, KEY_A, { queue });
  const second = injectInput(harness.session, KEY_B, { queue });
  assert.equal(first.event.seq, 1);
  assert.equal(second.event.seq, 2);
  assert.equal(harness.reaped(), 2);
  assert.equal(harness.audit.length, 2);
});

void test("input without a queue needs a cap (73)", () => {
  const harness = makeHarness();
  throwsWithCode(() => injectInput(harness.session, KEY_A), "SCHEMA_INVALID", false);
  const result = injectInput(harness.session, KEY_A, { cap: 10 });
  assert.equal(result.event.seq, 1);
  assert.equal(harness.reaped(), 2);
});

void test("input gate order — POLICY_DENIED before any enqueue or runner call (73)", () => {
  const harness = makeHarness();
  const queue = createInputQueue({ cap: 10, timeoutMs: SESSION_TIMEOUT_MS }, harness.clock.now);
  let runnerCalls = 0;
  throwsWithCode(
    () => injectInput(harness.session, KEY_A, {
      queue,
      decision: { machineAllowed: false, reasonCode: "unlabelled" },
      runner: () => { runnerCalls += 1; },
    }),
    "POLICY_DENIED",
    false,
  );
  assert.equal(runnerCalls, 0);
  assert.equal(queue.size, 0);
  assert.equal(harness.reaped(), 1);
  assert.equal(harness.audit[0]?.code, "POLICY_DENIED");
});

void test("input gate order — REALM_NOT_ACTIVE when not ready, event stays queued (73)", () => {
  const harness = makeHarness();
  const queue = createInputQueue({ cap: 10, timeoutMs: SESSION_TIMEOUT_MS }, harness.clock.now);
  let runnerCalls = 0;
  const status: DualHostStatus = { realmActive: true, machineState: "disabled", hostId: "omp" };
  throwsWithCode(
    () => injectInput(harness.session, KEY_A, {
      queue,
      status,
      runner: () => { runnerCalls += 1; },
    }),
    "REALM_NOT_ACTIVE",
    true,
  );
  assert.equal(runnerCalls, 0);
  assert.equal(queue.size, 1);
  assert.equal(harness.audit[0]?.code, "REALM_NOT_ACTIVE");
});

void test("input gate order — TOOL_TIMEOUT for an event waited past its bound (73)", () => {
  const harness = makeHarness();
  const queue = createInputQueue({ cap: 10, timeoutMs: 100 }, () => 0);
  queue.enqueue(KEY_A);
  let runnerCalls = 0;
  throwsWithCode(
    () => injectInput(harness.session, KEY_B, {
      queue,
      now: () => 1_000,
      runner: () => { runnerCalls += 1; },
    }),
    "TOOL_TIMEOUT",
    true,
  );
  assert.equal(runnerCalls, 0);
  assert.equal(queue.size, 2);
  assert.equal(harness.audit[0]?.code, "TOOL_TIMEOUT");
});

void test("gate-false input throws REALM_NOT_ACTIVE at the admission layer (73)", () => {
  const harness = makeHarness();
  const session: DesktopSession = {
    request: { host: "unlabelled", optIn: undefined, input: validInput(), timeoutMs: SESSION_TIMEOUT_MS },
    options: harness.session.options,
    ...(harness.session.audit ? { audit: harness.session.audit } : {}),
  };
  let runnerCalls = 0;
  throwsWithCode(
    () => injectInput(session, KEY_A, { cap: 10, runner: () => { runnerCalls += 1; } }),
    "REALM_NOT_ACTIVE",
    true,
  );
  assert.equal(runnerCalls, 0);
  assert.equal(harness.audit[0]?.code, "REALM_NOT_ACTIVE");
});

void test("app launch refuses an unknown id with SCHEMA_INVALID and never runs (73)", () => {
  const harness = makeHarness();
  let runnerCalls = 0;
  throwsWithCode(
    () => launchApp(harness.session, "unknown-app", [], {
      allowlist: ["freecad"],
      runner: () => { runnerCalls += 1; },
    }),
    "SCHEMA_INVALID",
    false,
  );
  assert.equal(runnerCalls, 0);
  assert.equal(harness.audit[0]?.tool, "launchApp");
  assert.equal(harness.audit[0].code, "SCHEMA_INVALID");
  // Without a configured allowlist the default admits nothing.
  throwsWithCode(
    () => launchApp(harness.session, "freecad", [], { runner: () => { runnerCalls += 1; } }),
    "SCHEMA_INVALID",
    false,
  );
  assert.equal(runnerCalls, 0);
});

void test("app launch admitted path — argv through the injected runner, no shell (73)", () => {
  const harness = makeHarness();
  const seen: { appId: string; args: readonly string[] }[] = [];
  const result = launchApp(harness.session, "freecad", ["--new", "--geometry=800x600"], {
    allowlist: ["freecad"],
    runner: (launch) => { seen.push({ appId: launch.appId, args: launch.args }); return { pid: 42 }; },
  });
  assert.deepEqual(result, { pid: 42 });
  assert.deepEqual(seen, [{ appId: "freecad", args: ["--new", "--geometry=800x600"] }]);
  assert.equal(Array.isArray(seen[0]?.args), true);
  assert.equal(harness.reaped(), 1);
  assert.equal(harness.audit.length, 1);
  assert.equal(harness.audit[0]?.tool, "launchApp");
  assert.equal(harness.audit[0].code, "ok");
});

void test("app launch passes shell-shaped args as one argv entry, never a shell string (73)", () => {
  const harness = makeHarness();
  const seen: string[] = [];
  const result = launchApp(harness.session, "freecad", ["a; rm -rf /"], {
    allowlist: ["freecad"],
    runner: (launch) => { seen.push(...launch.args); return launch.args.length; },
  });
  assert.equal(result, 1);
  assert.deepEqual(seen, ["a; rm -rf /"]);
  assert.equal(harness.reaped(), 1);
});

void test("app launch refuses malformed input and a missing runner (73)", () => {
  const harness = makeHarness();
  throwsWithCode(
    () => launchApp(harness.session, "", [], { allowlist: ["freecad"], runner: () => 1 }),
    "SCHEMA_INVALID",
    false,
  );
  throwsWithCode(
    () => launchApp(harness.session, "freecad", ["ok", ""], { allowlist: ["freecad"], runner: () => 1 }),
    "SCHEMA_INVALID",
    false,
  );
  throwsWithCode(
    () => launchApp(harness.session, "freecad", [], { allowlist: ["freecad"] }),
    "SCHEMA_INVALID",
    false,
  );
  assert.equal(harness.audit.length, 3);
  assert.equal(harness.reaped(), 0);
});
