// The Autonogrammer desktop tools (Phase 73, SPE-41497): the in-repo MCP
// contract — screenshot, input injection, app launch — as hermetic,
// dispatcher-independent wrappers over the U4 session path
// (src/autonogrammer/session.ts) and the Phase 72 input queue/apply
// (src/input/queue.ts, src/input/apply.ts). This module mints no machine
// rule of its own: every actuation is admitted through requestMachine,
// attached with attachMachine, executed with execMachine and torn down
// with teardownMachine exactly once per call, and the consumer side
// (Autonogrammer) lives outside this repo.
//
// Admission, once per call: requestMachine validates the session input
// first (U5 validateMachineInput) and only then checks the U1 gate
// (decideMachineAllowed) — a field error throws SCHEMA_INVALID, a false
// decision throws RealmError REALM_NOT_ACTIVE (retryable true) and a
// forged host throws POLICY_DENIED, exactly as in U4, never swallowed or
// converted here. The tool then starts and readies the per-session
// lifecycle (its caller's start step per U4), attaches, executes, and
// always tears down exactly once. attachMachine/execMachine (U4
// assertReady) refuse any non-ready machine with REALM_NOT_ACTIVE, so a
// gate-false machine is refused at both layers with the same code.
//
// Wire alignment (docs/architecture/contracts/api-desktop-attach.yaml
// 1.0.0): refusal codes name the frozen catalogue in src/core/errors.ts
// and match the desktop-attach decisions — REALM_NOT_ACTIVE for attach /
// not-active (refuseAttach), POLICY_DENIED for capability-less input
// (refuseInput), TOOL_TIMEOUT for a waited-out queue event,
// SCHEMA_INVALID for malformed input — and results carry the ToolResult
// pair { code, retryable }. An unavailable screenshot carries exactly
// the one U4 diagnostic shape { code: "REALM_NOT_ACTIVE", reason,
// retryable } from unavailableMachineDiagnostic and never a fake frame.
// Image descriptors use the wire names width, height, format, hash
// (lowercase hex sha256 of the bytes), area (width * height) and the
// optional truncated. No new wire endpoint is introduced here; these are
// the in-repo projections of /desktop/attach and /desktop/input for the
// Phase 73 join tests. Screen pixels and session bytes never enter an
// audit record.
//
// Audit (dispatcher pattern, src/tools/dispatch.ts #audited): every
// call — admitted, refused or unavailable — writes exactly one audit
// record carrying the tool name, the session id and the outcome code
// ("ok", or the refusal code). The record goes through the injected
// sink on the session when one is given; otherwise it reuses the
// existing audit seam appendAudit (src/audit/log.ts) under the session's
// state directory, mirroring the dispatcher's admission/result lines
// (tool + sessionId, redacted as a whole). The hermetic join tests
// inject the sink and assert one record per call.
//
// No process.env, no async, no process spawn anywhere: every machine
// actuation runs through the injected runner closure under execMachine.
// No new dependency (sha256 comes from node:crypto).

import { createHash } from "node:crypto";
import { appendAudit } from "../audit/log.js";
import {
  attachMachine,
  execMachine,
  requestMachine,
  teardownMachine,
  unavailableMachineDiagnostic,
} from "../autonogrammer/session.js";
import type {
  MachineSessionHandle,
  MachineSessionOptions,
  MachineSessionRequest,
  UnavailableMachineDiagnostic,
} from "../autonogrammer/types.js";
import { makeRealmError, RealmError, type ErrorCode } from "../core/errors.js";
import { decideMachineAllowed } from "../host-context/gate.js";
import type { HostContextDecision } from "../host-context/types.js";
import { createInputQueue, enqueueInput } from "../input/queue.js";
import { applyQueuedInput } from "../input/apply.js";
import type {
  DeviceInput,
  InputEvent,
  InputQueue,
  InputRunner,
} from "../input/types.js";
import { dualHostStatus } from "../status/machine-status.js";
import type { DualHostStatus } from "../status/types.js";
import type { MachineInput } from "../validate/machine-input.js";

// The error of these tools: always a catalogue RealmError, never a new
// code. Every refusal below is thrown through makeRealmError, so the
// reason text and retryable flag come only from src/core/errors.ts.
export type DesktopToolError = RealmError;

// The session of one desktop tool call: the U4 request plus its injected
// construction options (reap + clock), and the audit identity — the
// session id joining the call's audit record, and the injected audit
// sink. The sink receives one frozen { tool, sessionId, code, ts }
// record per call; when absent, the existing appendAudit seam is used.
interface DesktopSession {
  readonly request: MachineSessionRequest;
  readonly options: MachineSessionOptions;
  readonly sessionId?: string;
  readonly audit?: (record: DesktopAuditRecord) => void;
}

interface DesktopAuditRecord {
  readonly tool: string;
  readonly sessionId: string;
  readonly code: string;
  readonly ts: number;
}

// The raw capture the injected screenshot runner returns: the frame bytes
// plus the geometry the descriptor carries. The tool verifies the shape
// and derives hash and area; pixels are never inspected.
interface RawScreenshot {
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly format: "png" | "jpeg" | "raw";
  readonly truncated?: boolean;
}

type ScreenshotRunner = (input: MachineInput) => RawScreenshot;

// The image descriptor: wire names only, no pixel data.
interface ImageDescriptor {
  readonly width: number;
  readonly height: number;
  readonly format: "png" | "jpeg" | "raw";
  readonly hash: string;
  readonly area: number;
  readonly truncated?: boolean;
}

type ScreenshotResult =
  | { readonly state: "ready"; readonly image: ImageDescriptor }
  | ({ readonly state: "unavailable" } & UnavailableMachineDiagnostic);

// The injected signals of one input injection. queue supplies (and
// constrains) the bounded queue; without one, cap is required and the
// queue is created with timeoutMs defaulting to the session window.
// decision and status override the U1/U6 signals the tool derives from
// the admitted session — the hermetic join tests use them to prove the
// Phase 72 gate order. runner receives each applied event; without one,
// the applied value is the event itself.
interface InjectInputDeps {
  readonly queue?: InputQueue;
  readonly cap?: number;
  readonly timeoutMs?: number;
  readonly decision?: HostContextDecision;
  readonly status?: DualHostStatus;
  readonly now?: () => number;
  readonly runner?: InputRunner<unknown>;
}

interface InjectInputResult {
  readonly event: InputEvent;
  readonly applied: readonly unknown[];
}

// The launch the injected runner receives: an argv array, never a shell
// string. The module never spawns a process.
interface LaunchRequest {
  readonly appId: string;
  readonly args: readonly string[];
}

// The injected signals of one app launch. allowlist is the configured
// set of app ids the desktop may run; without one, no app id is
// admitted. runner is the injected exec closure.
interface LaunchDeps {
  readonly allowlist?: readonly string[];
  readonly runner?: (launch: LaunchRequest) => unknown;
}

// The frozen default allowlist: empty — no app id is admitted until the
// caller configures the allowlist. There is no silent mapping of an
// unknown id to a command.
const DEFAULT_APP_ALLOWLIST: readonly string[] = Object.freeze([]);

const SCREENSHOT_FORMATS: readonly string[] = ["png", "jpeg", "raw"];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clockOf(session: DesktopSession): () => number {
  return session.options.now ?? Date.now;
}

// The audit join key of a call: the explicit session id, else the U4
// machine id derived from the request host, else "unknown" — never
// empty, so the appendAudit seam's filename rule always holds.
function sessionIdOf(session: DesktopSession): string {
  if (typeof session.sessionId === "string" && session.sessionId.length > 0) {
    return session.sessionId;
  }
  const host: unknown = session.request.host;
  return typeof host === "string" && host.length > 0 ? `machine-${host}` : "unknown";
}

// Writes the one audit record of a call. The injected sink receives the
// frozen record directly; without one, the existing appendAudit seam is
// reused under the session's state directory (the dispatcher's
// tool + sessionId pattern, redacted as a whole, appended as one line).
function emitAudit(session: DesktopSession, tool: string, code: string): void {
  const sessionId = sessionIdOf(session);
  const record: DesktopAuditRecord = Object.freeze({
    tool,
    sessionId,
    code,
    ts: clockOf(session)(),
  });
  if (typeof session.audit === "function") {
    session.audit(record);
    return;
  }
  const stateDir: unknown = session.request.input.stateDir;
  if (typeof stateDir !== "string" || stateDir.length === 0) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  appendAudit(stateDir, {
    sessionId,
    tool,
    outcome: code === "ok" ? "ok" : (code as ErrorCode),
    phase: "result",
  });
}

// Runs body on one admitted session and tears the machine down exactly
// once, whether body succeeds, refuses or throws. Admission is the U4
// chain: requestMachine (validate first, gate second), start, markReady
// and attachMachine.
function withAdmittedSession<TValue>(
  session: DesktopSession,
  body: (handle: MachineSessionHandle) => TValue,
): TValue {
  const handle = requestMachine(session.request, session.options);
  try {
    handle.lifecycle.start();
    handle.lifecycle.markReady();
    attachMachine(handle);
    return body(handle);
  } finally {
    teardownMachine(handle);
  }
}

// Runs one audited call: exactly one audit record, carrying "ok" on
// success or the RealmError code on refusal. A refusal is never
// swallowed or converted.
function auditedCall<TValue>(
  session: DesktopSession,
  tool: string,
  run: () => TValue,
  outcomeCode: (result: TValue) => string = () => "ok",
): TValue {
  let result: TValue;
  try {
    result = run();
  } catch (error: unknown) {
    if (error instanceof RealmError) {
      emitAudit(session, tool, error.code);
    }
    throw error;
  }
  emitAudit(session, tool, outcomeCode(result));
  return result;
}

// Verifies the runner's raw capture and builds its image descriptor:
// sha256 hex of the bytes, area as width * height, truncated only when
// the runner said so. A malformed capture is SCHEMA_INVALID and never
// a fake frame.
function toImageDescriptor(raw: RawScreenshot): ImageDescriptor {
  const record = raw as unknown as Record<string, unknown>;
  if (!isPlainObject(record)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const bytes = record["bytes"];
  const width = record["width"];
  const height = record["height"];
  const format = record["format"];
  const truncated = record["truncated"];
  if (
    !(bytes instanceof Uint8Array) ||
    typeof width !== "number" ||
    !Number.isInteger(width) ||
    width < 1 ||
    typeof height !== "number" ||
    !Number.isInteger(height) ||
    height < 1 ||
    typeof format !== "string" ||
    !SCREENSHOT_FORMATS.includes(format)
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (truncated !== undefined && typeof truncated !== "boolean") {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const hash = createHash("sha256").update(bytes).digest("hex");
  return Object.freeze({
    width,
    height,
    format: format as "png" | "jpeg" | "raw",
    hash,
    area: width * height,
    ...(truncated === true ? { truncated: true as const } : {}),
  });
}

// Captures one frame through the injected runner under execMachine. No
// runner means unavailable (never a fake frame); an exec expiry also
// returns the one diagnostic shape naming the expired window.
function captureScreenshot(
  handle: MachineSessionHandle,
  runner: ScreenshotRunner | undefined,
  now: () => number,
): ScreenshotResult {
  if (runner === undefined) {
    return Object.freeze({
      state: "unavailable" as const,
      ...unavailableMachineDiagnostic("no screenshot runner injected", true),
    });
  }
  const executed = execMachine(handle, (input) => runner(input), now);
  if (!executed.ok) {
    return Object.freeze({
      state: "unavailable" as const,
      code: executed.code,
      reason: executed.reason,
      retryable: executed.retryable,
    });
  }
  return Object.freeze({ state: "ready" as const, image: toImageDescriptor(executed.value) });
}

// The screenshot tool: fetchScreenshot(session, runner?) returns
// { state: "ready", image } or the unavailable diagnostic, and admits
// the session exactly once per call, audited as described above.
export function fetchScreenshot(
  session: DesktopSession,
  runner?: ScreenshotRunner,
): ScreenshotResult {
  return auditedCall(
    session,
    "fetchScreenshot",
    () => {
      if (runner !== undefined && typeof runner !== "function") {
        throw makeRealmError("SCHEMA_INVALID");
      }
      return withAdmittedSession(session, (handle) =>
        captureScreenshot(handle, runner, clockOf(session)),
      );
    },
    (result) => (result.state === "ready" ? "ok" : result.code),
  );
}

// The input injection tool: wraps the Phase 72 queue/apply without
// reimplementing either. The gate order is enqueueInput's and
// applyQueuedInput's — POLICY_DENIED (false U1 decision) ->
// REALM_NOT_ACTIVE (machine not ready) -> TOOL_TIMEOUT (event waited
// past its bound) — and seq is assigned by the queue at enqueue,
// monotonic per queue and never reused. The machine actuation itself
// runs through execMachine: the injected runner (or the event itself)
// is applied only on an admitted, ready machine, and an exec expiry
// surfaces as REALM_NOT_ACTIVE.
export function injectInput(
  session: DesktopSession,
  input: DeviceInput,
  deps: InjectInputDeps = {},
): InjectInputResult {
  return auditedCall(session, "injectInput", () =>
    withAdmittedSession(session, (handle) => {
      const now = deps.now ?? clockOf(session);
      if (deps.queue === undefined && deps.cap === undefined) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      const queue =
        deps.queue ??
        createInputQueue(
          { cap: deps.cap as number, timeoutMs: deps.timeoutMs ?? handle.timeoutMs },
          now,
        );
      const decision =
        deps.decision ??
        decideMachineAllowed(
          { host: session.request.host === "unlabelled" ? null : session.request.host },
          session.request.optIn,
        );
      const event = enqueueInput(queue, decision, input, now);
      const status =
        deps.status ?? dualHostStatus(true, handle.lifecycle.snapshot(), session.request.host);
      const runner = deps.runner ?? ((queued: InputEvent) => queued);
      const applied = applyQueuedInput(
        queue,
        (queued) => {
          const executed = execMachine(handle, () => runner(queued), now);
          if (!executed.ok) {
            throw makeRealmError("REALM_NOT_ACTIVE");
          }
          return executed.value;
        },
        { decision, status, now },
      );
      return Object.freeze({ event, applied });
    }),
  );
}

// The app launch tool: validated allowlist-style with
// validateMachineInput semantics — exact membership, no coercion, no
// silent mapping. The app id and args are validated before admission
// (U4's validate-first rule), an unknown app id is a documented REFUSAL
// with SCHEMA_INVALID, and the admitted launch executes only through the
// injected runner as an argv array — this module never spawns a shell.
export function launchApp(
  session: DesktopSession,
  appId: string,
  args: readonly string[] = [],
  deps: LaunchDeps = {},
): unknown {
  return auditedCall(session, "launchApp", () => {
    if (typeof appId !== "string" || appId.length === 0) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const allowlist = deps.allowlist ?? DEFAULT_APP_ALLOWLIST;
    if (!allowlist.includes(appId)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    if (
      !Array.isArray(args) ||
      args.some((arg) => typeof arg !== "string" || arg.length === 0)
    ) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    if (typeof deps.runner !== "function") {
      throw makeRealmError("SCHEMA_INVALID");
    }
    const runner = deps.runner;
    const argv: readonly string[] = args;
    const launch: LaunchRequest = Object.freeze({
      appId,
      args: Object.freeze([...argv]),
    });
    return withAdmittedSession(session, (handle) => {
      const executed = execMachine(handle, () => runner(launch), clockOf(session));
      if (!executed.ok) {
        throw makeRealmError("REALM_NOT_ACTIVE");
      }
      return executed.value;
    });
  });
}
