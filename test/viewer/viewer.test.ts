// Hermetic tests for the Phase 74 human viewer (SPE-41498): named
// credential validation, the lock state machine with an injected
// clock, type-only dual-host status reading, and screenshot
// passthrough through the injected closure. No live stack, no
// machine, no frame capture: every screenshot result comes from a
// stub closure, and every instant comes from a fake clock.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createViewerSession,
  lockSession,
  openSession,
  status,
  unlockSession,
  type ScreenshotState,
  type ViewerSession,
} from "../../src/viewer/viewer.js";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import type { DualHostStatus } from "../../src/status/types.js";
import type { MachineSnapshot } from "../../src/machine/lifecycle.js";

const ALLOWED: readonly string[] = ["operator-alice", "operator-bob"];
const LOCK_TIMEOUT_MS = 5_000;

function throwsWithCode(action: () => unknown, code: ErrorCode): void {
  assert.throws(
    action,
    (error: unknown) => error instanceof RealmError && error.code === code,
  );
}

function makeClock(startAt = 0): { now: () => number; advance: (ms: number) => void; set: (ms: number) => void } {
  let current = startAt;
  return {
    now: () => current,
    advance: (ms: number) => { current += ms; },
    set: (ms: number) => { current = ms; },
  };
}

function makeViewer(overrides?: { status?: DualHostStatus; screenshot?: (runner: unknown) => ScreenshotState }): ViewerSession {
  return createViewerSession("operator-alice", ALLOWED, {
    lockTimeoutMs: LOCK_TIMEOUT_MS,
    ...(overrides?.status === undefined ? {} : { status: overrides.status }),
    ...(overrides?.screenshot === undefined ? {} : { screenshot: overrides.screenshot }),
  });
}

const READY_SCREENSHOT: ScreenshotState = Object.freeze({
  state: "ready" as const,
  image: Object.freeze({
    width: 1024,
    height: 768,
    format: "png" as const,
    hash: "a".repeat(64),
    area: 1024 * 768,
  }),
});

const UNAVAILABLE_SCREENSHOT: ScreenshotState = Object.freeze({
  state: "unavailable" as const,
  code: "REALM_NOT_ACTIVE" as const,
  reason: "realm is not active",
  retryable: true,
});
// The discriminant read through a function, so the branch guard below
// compares a typed union value instead of the literal the assert narrowed.
function stateOfScreenshot(result: { readonly state: "ready" | "unavailable" }): "ready" | "unavailable" {
  return result.state;
}

void test("unknown credential name is refused SCHEMA_INVALID (74)", () => {
  throwsWithCode(() => createViewerSession("operator-mallory", ALLOWED), "SCHEMA_INVALID");
  throwsWithCode(() => createViewerSession("operator-alice", []), "SCHEMA_INVALID");
});

void test("empty credential name is refused SCHEMA_INVALID (74)", () => {
  throwsWithCode(() => createViewerSession("", ALLOWED), "SCHEMA_INVALID");
  throwsWithCode(() => createViewerSession("   ", ALLOWED), "SCHEMA_INVALID");
});

void test("createViewerSession starts Locked with the selected name only (74)", () => {
  const viewer = makeViewer();
  assert.equal(viewer.credential, "operator-alice");
  assert.equal(viewer.lock, "Locked");
  assert.equal(viewer.lockTimeoutMs, LOCK_TIMEOUT_MS);
  assert.equal(typeof viewer.sessionId, "string");
  assert.ok(viewer.sessionId.length > 0);
  assert.deepEqual(viewer.status, { realmActive: false, machineState: "not-applicable", hostId: "" });
  assert.deepEqual(Object.keys(viewer).sort(), ["credential", "lock", "lockTimeoutMs", "screenshot", "sessionId", "status"]);
  assert.ok(Object.isFrozen(viewer));
  assert.ok(Object.isFrozen(viewer.status));
});

void test("openSession opens a fresh Locked session and is idempotent once Unlocked (74)", () => {
  const viewer = makeViewer();
  const opened = openSession(viewer);
  assert.equal(opened.lock, "Unlocked");
  assert.equal(viewer.lock, "Locked");
  assert.equal(openSession(opened), opened);
});

void test("lockSession locks and an already-locked session is an idempotent no-op (74)", () => {
  const clock = makeClock(1_000);
  const opened = openSession(makeViewer());
  const locked = lockSession(opened, clock.now);
  assert.equal(locked.lock, "Locked");
  clock.advance(1_000);
  const relocked = lockSession(locked, clock.now);
  assert.equal(relocked, locked);
  assert.equal(relocked.lock, "Locked");
});

void test("unlockSession unlocks only from Locked, else SCHEMA_INVALID (74)", () => {
  const opened = openSession(makeViewer());
  throwsWithCode(() => unlockSession(opened), "SCHEMA_INVALID");
  const locked = lockSession(opened);
  const unlocked = unlockSession(locked);
  assert.equal(unlocked.lock, "Unlocked");
  throwsWithCode(() => unlockSession(unlocked), "SCHEMA_INVALID");
});

void test("timed lock opens only after lockTimeoutMs on the injected clock (74)", () => {
  const clock = makeClock(10_000);
  const opened = openSession(makeViewer());
  const locked = lockSession(opened, clock.now);
  clock.set(10_000 + LOCK_TIMEOUT_MS - 1);
  assert.equal(openSession(locked, clock.now), locked);
  assert.equal(openSession(locked, clock.now).lock, "Locked");
  clock.set(10_000 + LOCK_TIMEOUT_MS);
  const reopened = openSession(locked, clock.now);
  assert.equal(reopened.lock, "Unlocked");
  assert.notEqual(reopened, locked);
});

void test("lock timeout also accepts the { now } options form (74)", () => {
  const clock = makeClock(0);
  const opened = openSession(makeViewer());
  const locked = lockSession(opened, { now: clock.now });
  clock.set(LOCK_TIMEOUT_MS);
  assert.equal(openSession(locked, { now: clock.now }).lock, "Unlocked");
});

void test("status returns the stored DualHostStatus and the credential name only (74)", () => {
  const viewer = makeViewer({
    status: { realmActive: true, machineState: "ready", hostId: "host-1" },
  });
  const result = status(viewer);
  assert.deepEqual(result, {
    status: { realmActive: true, machineState: "ready", hostId: "host-1" },
    credentialName: "operator-alice",
  });
  assert.deepEqual(Object.keys(result).sort(), ["credentialName", "status"]);
  assert.deepEqual(Object.keys(result.status).sort(), ["hostId", "machineState", "realmActive"]);
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.status));
});

void test("status derives not-applicable, disabled and ready from snapshots (74)", () => {
  const viewer = makeViewer();
  const readySnapshot: MachineSnapshot = { machineId: "machine-1", state: "ready", failureCode: null };
  assert.deepEqual(status(viewer, true, readySnapshot, "host-1").status, {
    realmActive: true, machineState: "ready", hostId: "host-1",
  });
  assert.deepEqual(status(viewer, true, null, "host-1").status, {
    realmActive: true, machineState: "disabled", hostId: "host-1",
  });
  assert.deepEqual(status(viewer, false, readySnapshot, "host-1").status, {
    realmActive: false, machineState: "not-applicable", hostId: "host-1",
  });
  assert.deepEqual(status(viewer, true, readySnapshot, "").status, {
    realmActive: true, machineState: "not-applicable", hostId: "",
  });
  assert.deepEqual(status(viewer, { realmActive: true, machineSnapshot: readySnapshot, hostId: "host-2" }).status, {
    realmActive: true, machineState: "ready", hostId: "host-2",
  });
});

void test("screenshot passthrough returns the ready image descriptor unchanged (74)", () => {
  const viewer = makeViewer({ screenshot: () => READY_SCREENSHOT });
  const result = viewer.screenshot();
  const expectedState: "ready" | "unavailable" = "ready";
  const state = stateOfScreenshot(result);
  assert.equal(result.state, expectedState);
  assert.deepEqual(result, READY_SCREENSHOT);
  assert.ok(Object.isFrozen(result));
  if (state === "ready") {
    assert.deepEqual(Object.keys(result.image).sort(), ["area", "format", "hash", "height", "width"]);
    assert.ok(Object.isFrozen(result.image));
  }
});

void test("screenshot passthrough forwards the runner to the injected closure (74)", () => {
  const seen: unknown[] = [];
  const viewer = makeViewer({
    screenshot: (runner: unknown) => { seen.push(runner); return UNAVAILABLE_SCREENSHOT; },
  });
  const fakeRunner = () => { throw new Error("runner must not be invoked by the viewer"); };
  assert.deepEqual(viewer.screenshot(fakeRunner as never), UNAVAILABLE_SCREENSHOT);
  assert.deepEqual(seen, [fakeRunner]);
});

void test("unavailable screenshot carries no secret and is deep-frozen (74)", () => {
  const withSecret = {
    state: "unavailable",
    code: "REALM_NOT_ACTIVE",
    reason: "realm is not active",
    retryable: true,
    secretValue: "must-not-leak",
    credential: "must-not-leak",
  } as unknown as ScreenshotState;
  const viewer = makeViewer({ screenshot: () => withSecret });
  const result = viewer.screenshot();
  assert.deepEqual(result, UNAVAILABLE_SCREENSHOT);
  assert.deepEqual(Object.keys(result).sort(), ["code", "reason", "retryable", "state"]);
  assert.equal("secretValue" in result, false);
  assert.equal("credential" in result, false);
  assert.ok(Object.isFrozen(result));
  assert.equal(JSON.stringify(result).includes("must-not-leak"), false);
});

void test("screenshot without an injected closure reports unavailable, never a fake frame (74)", () => {
  const viewer = makeViewer();
  const result = viewer.screenshot();
  const expectedState: "ready" | "unavailable" = "unavailable";
  const state = stateOfScreenshot(result);
  assert.equal(result.state, expectedState);
  if (state === "unavailable") {
    assert.equal(result.code, "REALM_NOT_ACTIVE");
    assert.equal(result.retryable, true);
    assert.equal(typeof result.reason, "string");
    assert.ok(result.reason.length > 0);
  }
  assert.deepEqual(Object.keys(result).sort(), ["code", "reason", "retryable", "state"]);
  assert.ok(Object.isFrozen(result));
});

void test("lock and unlock preserve identity fields and the screenshot closure (74)", () => {
  const viewer = makeViewer({ screenshot: () => READY_SCREENSHOT });
  const opened = openSession(viewer);
  const locked = lockSession(opened);
  const unlocked = unlockSession(locked);
  assert.equal(unlocked.sessionId, viewer.sessionId);
  assert.equal(unlocked.credential, viewer.credential);
  assert.deepEqual(unlocked.status, viewer.status);
  assert.deepEqual(unlocked.screenshot(), READY_SCREENSHOT);
});
