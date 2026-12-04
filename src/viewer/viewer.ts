// The human viewer session (Phase 74, SPE-41498): a named-credential,
// lock-aware viewer over the Phase 71 display transport and the Phase 73
// screenshot shape. This module owns no machine, starts no container,
// reads no environment and performs no I/O: it is a pure, frozen state
// holder plus pure transitions, so the hermetic lane can prove the whole
// surface without a live stack.
//
// Credential: `credential` is the SELECTED credential NAME only (the
// caller-provided allowlist entry the operator chose). It is never a
// secret value, never resolved from storage, and never echoed into a
// status or screenshot result: `status` returns only the name, and
// screenshot passthrough returns only the image descriptor or the
// unavailable diagnostic. No secret material can enter this module at
// all — the allowlist is a list of names, not values.
//
// Type-only edges: the dual-host status (src/status/machine-status.js)
// and the screenshot service (src/desktop/tools.js, fetchScreenshot)
// are imported as types only. There is no runtime import of either
// module, so this file cannot actuate a machine, cannot capture a
// frame, and cannot drive a lifecycle. Status derivation reads the
// DualHostStatus shape (realmActive, machineState, hostId) and the
// machine snapshot state field only. Screenshot results reuse the
// fetchScreenshot return shape by type (`ScreenshotState`) and are
// produced only through the caller-injected screenshot closure: the
// caller wires that closure to fetchScreenshot (or a hermetic stub),
// and this module passes the runner through to it unchanged. The
// Phase 73 descriptor is never re-derived here.
//
// Lock and clock: a fresh session starts Locked (fail-closed: no
// viewing until opened). `openSession` opens a Locked session, but a
// timed lock (from `lockSession` with an injected clock) opens only
// once its `lockTimeoutMs` has elapsed on that same injected clock.
// `lockSession` moves Unlocked -> Locked and is an idempotent no-op
// when already Locked (it never extends the original lock instant).
// `unlockSession` moves Locked -> Unlocked and throws SCHEMA_INVALID
// from any other state. Every clock read goes through the injected
// `now` argument only — function form or `{ now }` options form — and
// there is no default wall clock inside the logic, so tests control
// time deterministically. A lock taken without a clock carries no
// timestamp and never expires on its own; only an explicit unlock or
// an `openSession` on an untimed lock clears it.
//
// Sessions are immutable: every transition returns a new frozen
// session (or the same frozen session for an idempotent no-op) and
// never mutates its input. Lock timestamps and the screenshot closure
// live in a module WeakMap keyed by session identity, never as extra
// fields on the session, so the public shape stays exactly
// { sessionId, credential, status, lock, lockTimeoutMs, screenshot }.

import { makeRealmError } from "../core/errors.js";
import type { DualHostStatus } from "../status/machine-status.js";
import type * as DesktopTools from "../desktop/tools.js";
import type { MachineSnapshot } from "../machine/lifecycle.js";

// The Phase 73 screenshot result shape, reused by type only: the
// caller-injected closure returns exactly what fetchScreenshot
// returns ({ state: "ready", image } or the REALM_NOT_ACTIVE
// unavailable diagnostic), and this module passes it through.
export type ScreenshotState = ReturnType<typeof DesktopTools.fetchScreenshot>;

type ScreenshotRunner = Parameters<typeof DesktopTools.fetchScreenshot>[1];
type ScreenshotClosure = (runner: ScreenshotRunner) => ScreenshotState;

// One human viewer session: identity, the selected credential name,
// the dual-host status read for it, the lock state, and the lock
// timeout. `screenshot` is the passthrough door: it forwards its
// runner argument to the injected closure (or reports unavailable
// when no closure was injected) and returns only the descriptor or
// the diagnostic — never credential material, never pixels.
export interface ViewerSession {
  readonly sessionId: string;
  readonly credential: string;
  readonly status: DualHostStatus;
  readonly lock: "Locked" | "Unlocked";
  readonly lockTimeoutMs: number;
  readonly screenshot: (runner?: ScreenshotRunner) => ScreenshotState;
}

type Clock = () => number;

interface Internal {
  readonly lockedAtMs: number | null;
  readonly screenshotClosure: ScreenshotClosure | undefined;
}

const internals = new WeakMap<ViewerSession, Internal>();

const DEFAULT_LOCK_TIMEOUT_MS = 30_000;

const MACHINE_STATES: readonly string[] = Object.freeze([
  "disabled",
  "starting",
  "ready",
  "failed-to-start",
  "stopping",
  "stopped",
  "orphaned-reaped",
]);

const STATUS_MACHINE_STATES: readonly string[] = Object.freeze([
  ...MACHINE_STATES,
  "not-applicable",
]);

let nextSessionNumber = 1;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(): never {
  throw makeRealmError("SCHEMA_INVALID");
}

function requireViewer(viewer: ViewerSession): void {
  if (!isRecord(viewer)) {
    invalid();
  }
  if (typeof viewer.sessionId !== "string" || viewer.sessionId.length === 0) {
    invalid();
  }
  if (typeof viewer.credential !== "string" || viewer.credential.length === 0) {
    invalid();
  }
  const lock: string = viewer.lock;
  if (lock !== "Locked" && lock !== "Unlocked") {
    invalid();
  }
  if (
    typeof viewer.lockTimeoutMs !== "number" ||
    !Number.isInteger(viewer.lockTimeoutMs) ||
    viewer.lockTimeoutMs < 1
  ) {
    invalid();
  }
  if (typeof viewer.screenshot !== "function") {
    invalid();
  }
  copyStatus(viewer.status);
}

function copyStatus(status: DualHostStatus): DualHostStatus {
  if (!isRecord(status)) {
    invalid();
  }
  if (typeof status.realmActive !== "boolean") {
    invalid();
  }
  if (typeof status.machineState !== "string" || !STATUS_MACHINE_STATES.includes(status.machineState)) {
    invalid();
  }
  if (typeof status.hostId !== "string") {
    invalid();
  }
  return Object.freeze({
    realmActive: status.realmActive,
    machineState: status.machineState,
    hostId: status.hostId,
  });
}

function deriveStatus(
  realmActive: boolean,
  snapshot: MachineSnapshot | null | undefined,
  hostId: string,
): DualHostStatus {
  if (typeof hostId !== "string") {
    invalid();
  }
  if (!realmActive || hostId === "" || hostId === "unlabelled") {
    return Object.freeze({ realmActive, machineState: "not-applicable" as const, hostId });
  }
  if (snapshot === null || snapshot === undefined) {
    return Object.freeze({ realmActive, machineState: "disabled" as const, hostId });
  }
  if (!isRecord(snapshot) || typeof snapshot.state !== "string" || !MACHINE_STATES.includes(snapshot.state)) {
    invalid();
  }
  return Object.freeze({ realmActive, machineState: snapshot.state, hostId });
}

function readClock(clockArg: Clock | { now?: Clock } | undefined): Clock | undefined {
  if (clockArg === undefined) {
    return undefined;
  }
  if (typeof clockArg === "function") {
    return clockArg;
  }
  if (isRecord(clockArg) && typeof clockArg.now === "function") {
    return clockArg.now;
  }
  return invalid();
}

function readNow(clockArg: Clock | { now?: Clock } | undefined): number | undefined {
  const clock = readClock(clockArg);
  if (clock === undefined) {
    return undefined;
  }
  const value = clock();
  if (typeof value !== "number" || !Number.isFinite(value)) {
    invalid();
  }
  return value;
}

function unavailableScreenshot(): ScreenshotState {
  const error = makeRealmError("REALM_NOT_ACTIVE");
  return Object.freeze({
    state: "unavailable" as const,
    code: "REALM_NOT_ACTIVE" as const,
    reason: error.reason,
    retryable: error.retryable,
  });
}

function captureScreenshot(
  closure: ScreenshotClosure | undefined,
  runner: ScreenshotRunner,
): ScreenshotState {
  if (closure === undefined) {
    return unavailableScreenshot();
  }
  const result: unknown = closure(runner);
  if (!isRecord(result)) {
    invalid();
  }
  if (result["state"] === "ready") {
    const image = result["image"];
    if (!isRecord(image)) {
      invalid();
    }
    const width = image["width"];
    const height = image["height"];
    const format = image["format"];
    const hash = image["hash"];
    const area = image["area"];
    const truncated = image["truncated"];
    if (
      typeof width !== "number" ||
      typeof height !== "number" ||
      typeof hash !== "string" ||
      typeof area !== "number"
    ) {
      invalid();
    }
    if (format !== "png" && format !== "jpeg" && format !== "raw") {
      invalid();
    }
    if (truncated !== undefined && typeof truncated !== "boolean") {
      invalid();
    }
    const descriptor = truncated === undefined
      ? Object.freeze({ width, height, format, hash, area })
      : Object.freeze({ width, height, format, hash, area, truncated });
    return Object.freeze({ state: "ready" as const, image: descriptor });
  }
  if (result["state"] === "unavailable") {
    if (
      result["code"] !== "REALM_NOT_ACTIVE" ||
      typeof result["reason"] !== "string" ||
      typeof result["retryable"] !== "boolean"
    ) {
      invalid();
    }
    const reason = result["reason"];
    const retryable = result["retryable"];
    return Object.freeze({
      state: "unavailable" as const,
      code: "REALM_NOT_ACTIVE" as const,
      reason,
      retryable,
    });
  }
  return invalid();
}

function makeSession(
  fields: {
    readonly sessionId: string;
    readonly credential: string;
    readonly status: DualHostStatus;
    readonly lock: "Locked" | "Unlocked";
    readonly lockTimeoutMs: number;
  },
  internal: Internal,
): ViewerSession {
  const session: ViewerSession = Object.freeze({
    sessionId: fields.sessionId,
    credential: fields.credential,
    status: copyStatus(fields.status),
    lock: fields.lock,
    lockTimeoutMs: fields.lockTimeoutMs,
    screenshot: (runner?: ScreenshotRunner): ScreenshotState =>
      captureScreenshot(internal.screenshotClosure, runner),
  });
  internals.set(session, internal);
  return session;
}

function internalOf(viewer: ViewerSession): Internal {
  return internals.get(viewer) ?? { lockedAtMs: null, screenshotClosure: undefined };
}

function transition(
  viewer: ViewerSession,
  lock: "Locked" | "Unlocked",
  lockedAtMs: number | null,
): ViewerSession {
  const internal = internalOf(viewer);
  return makeSession(
    {
      sessionId: viewer.sessionId,
      credential: viewer.credential,
      status: viewer.status,
      lock,
      lockTimeoutMs: viewer.lockTimeoutMs,
    },
    { lockedAtMs, screenshotClosure: internal.screenshotClosure },
  );
}

// Creates a viewer session for the named credential. `allowedNames`
// is the caller-provided list of selectable credential names; an
// empty or unknown name is SCHEMA_INVALID. The session starts Locked
// and is opened with `openSession`. Options carry only names and
// shapes: an explicit session id, the lock timeout, the dual-host
// status to read, and the injected screenshot closure. No secret
// value is accepted or stored anywhere in these options.
export function createViewerSession(
  credentialName: string,
  allowedNames: readonly string[],
  options?: {
    readonly sessionId?: string;
    readonly lockTimeoutMs?: number;
    readonly status?: DualHostStatus;
    readonly screenshot?: ScreenshotClosure;
  },
): ViewerSession {
  if (typeof credentialName !== "string" || credentialName.length === 0) {
    invalid();
  }
  if (!Array.isArray(allowedNames)) {
    invalid();
  }
  for (const name of allowedNames) {
    if (typeof name !== "string" || name.length === 0) {
      invalid();
    }
  }
  if (!allowedNames.includes(credentialName)) {
    invalid();
  }
  const sessionId = options?.sessionId;
  if (sessionId !== undefined && (typeof sessionId !== "string" || sessionId.length === 0)) {
    invalid();
  }
  const lockTimeoutMs = options?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  if (typeof lockTimeoutMs !== "number" || !Number.isInteger(lockTimeoutMs) || lockTimeoutMs < 1) {
    invalid();
  }
  const screenshotClosure = options?.screenshot;
  if (screenshotClosure !== undefined && typeof screenshotClosure !== "function") {
    invalid();
  }
  const status = options?.status === undefined
    ? Object.freeze({ realmActive: false, machineState: "not-applicable" as const, hostId: "" })
    : copyStatus(options.status);
  const id = sessionId ?? `viewer-${String(nextSessionNumber)}`;
  nextSessionNumber += 1;
  return makeSession(
    { sessionId: id, credential: credentialName, status, lock: "Locked", lockTimeoutMs },
    { lockedAtMs: null, screenshotClosure },
  );
}

// Opens a viewer session. An Unlocked session is returned unchanged
// (idempotent). A Locked session with no lock timestamp (a fresh
// session) opens at once. A timed Locked session opens only when the
// injected clock shows `lockTimeoutMs` elapsed since the lock;
// otherwise the Locked session is returned unchanged. The clock is
// the injected argument only.
export function openSession(
  viewer: ViewerSession,
  clockArg?: Clock | { now?: Clock },
): ViewerSession {
  requireViewer(viewer);
  if (viewer.lock === "Unlocked") {
    return viewer;
  }
  const internal = internalOf(viewer);
  if (internal.lockedAtMs === null) {
    return transition(viewer, "Unlocked", null);
  }
  const nowValue = readNow(clockArg);
  if (nowValue === undefined) {
    return viewer;
  }
  if (nowValue - internal.lockedAtMs >= viewer.lockTimeoutMs) {
    return transition(viewer, "Unlocked", null);
  }
  return viewer;
}

// Locks a viewer session: Unlocked -> Locked, recording the injected
// clock instant when one is supplied. Already Locked is an idempotent
// no-op that returns the same session and keeps the original lock
// instant (the timeout is never extended by a repeat lock).
export function lockSession(
  viewer: ViewerSession,
  clockArg?: Clock | { now?: Clock },
): ViewerSession {
  requireViewer(viewer);
  if (viewer.lock === "Locked") {
    return viewer;
  }
  const lockedAtMs = readNow(clockArg) ?? null;
  return transition(viewer, "Locked", lockedAtMs);
}

// Unlocks a viewer session: Locked -> Unlocked. From any other state
// this is SCHEMA_INVALID — an already-unlocked session must not be
// unlocked again, so a double unlock is a caller error, not a no-op.
export function unlockSession(viewer: ViewerSession): ViewerSession {
  requireViewer(viewer);
  if (viewer.lock !== "Locked") {
    invalid();
  }
  return transition(viewer, "Unlocked", null);
}

type StatusInput =
  | DualHostStatus
  | {
      readonly realmActive: boolean;
      readonly machineSnapshot?: MachineSnapshot | null;
      readonly snapshot?: MachineSnapshot | null;
      readonly hostId: string;
    };

function resolveStatus(
  viewerStatus: DualHostStatus,
  realmActive: boolean | StatusInput | undefined,
  snapshot: MachineSnapshot | null | undefined,
  hostId: string | undefined,
): DualHostStatus {
  if (realmActive === undefined) {
    return copyStatus(viewerStatus);
  }
  if (typeof realmActive === "boolean") {
    return deriveStatus(realmActive, snapshot, hostId ?? "");
  }
  if (isRecord(realmActive)) {
    if ("machineState" in realmActive) {
      return copyStatus(realmActive as DualHostStatus);
    }
    if (typeof realmActive.realmActive === "boolean" && typeof realmActive.hostId === "string") {
      const input = realmActive;
      return deriveStatus(input.realmActive, input.machineSnapshot ?? input.snapshot, input.hostId);
    }
  }
  return invalid();
}

// Reads the operator status of a viewer session: the dual-host
// status (the stored one, an explicit DualHostStatus, or one derived
// from a realm-active flag, machine snapshot and host id) plus the
// selected credential NAME. The result is frozen and carries no
// credential material and no pixels — only the status fact and the
// name the operator selected.
export function status(
  viewer: ViewerSession,
  realmActive?: boolean | StatusInput,
  snapshot?: MachineSnapshot | null,
  hostId?: string,
): { readonly status: DualHostStatus; readonly credentialName: string } {
  requireViewer(viewer);
  const resolved = resolveStatus(viewer.status, realmActive, snapshot, hostId);
  return Object.freeze({
    status: copyStatus(resolved),
    credentialName: viewer.credential,
  });
}
