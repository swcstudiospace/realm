// Desktop attach transport (Phase 71 U2, WS2 allow path; API-DesktopAttach 1.0.0).
// Wires the admitted attach path whose pure rules already live in
// `./desktop-attach.js` (`desktopState`, `attachProbeOk`,
// `validateDesktopAttachRecord`): this module names no new policy, it only
// carries the control-socket bytes to those rules and back.
//
// Refs: phase 71 U2; `docs/architecture/contracts/api-desktop-attach.yaml`
// 1.0.0 (operations `desktopState`, `desktopAttach`); data contract
// `SC-DesktopAttach` v1.0.0 (C16); ADR-0019 NON-ADMISSION;
// `sandbox/Dockerfile.desktop` §NON-ADMISSION; threat X15 (capability-less
// input/attach lands 0 bytes); AC-117/AC-118/AC-119/AC-120/AC-124.
//
// Shape of the path (fail-closed D4 throughout):
// - Loopback-only per the U1 decision: the attach rides the control socket
//   (`unix://` scheme, absolute socket path, never a TCP listener). Anything
//   else never reaches the gate (see `isLoopbackSocketTarget`).
// - Capability token with the attach capability (`daemon.attach`, the same
//   capability `requiredCapability` maps `retry` to) verified at the gate
//   before any probe runs. Without it the outcome is the refusal path with
//   0 session bytes: POLICY_DENIED (retryable false, the AC-120/X15 shape),
//   never a partial attach.
// - Every async boundary is timeout-bounded by symbol only
//   (`DESKTOP_ATTACH_TIMEOUT_MS`, from `DESKTOP_PROBE_BUDGET`); a bound that
//   fires refuses with the catalogue code, never a partial attach.
// - The receipt carries the policy decision, the token hash (sha256 of the
//   token; the raw token is a secret and is never persisted, logged, or
//   audited), the timeout and the correlationId.
// - No input path (Phase 72), no viewer (Phase 74), no transport beyond the
//   single attach path.

import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { withTimeout } from "../core/timeout.js";
import {
  attachProbeOk,
  DESKTOP_CONTRACT_VERSION,
  DESKTOP_PROBE_BUDGET,
  desktopState,
  isTokenHash,
  refuseAttach,
  validateDesktopAttachRecord,
  type AttachResponse,
  type DesktopAttachRecord,
  type DesktopToolResult,
} from "./desktop-attach.js";

/** Contract version this transport serves (by symbol; 1.0.0 with the pure rules). */
export const DESKTOP_TRANSPORT_VERSION = DESKTOP_CONTRACT_VERSION;

/** Attach timeout bound in milliseconds (by symbol; AC-118 probe budget). */
export const DESKTOP_ATTACH_TIMEOUT_MS = DESKTOP_PROBE_BUDGET.timeoutMs;

/** Consecutive probe landings that complete an attach (by symbol; AC-118). */
export const DESKTOP_ATTACH_PROBE_ATTEMPTS = DESKTOP_PROBE_BUDGET.attempts;

/** Recorded allow decision carried by the versioned receipt. */
export const DESKTOP_ATTACH_POLICY_DECISION = "allow";

/** Scheme of the loopback-only attach path (U1 decision: control socket, no TCP). */
export const DESKTOP_TRANSPORT_SCHEME = "unix://";

// The tool shape whose required capability is the attach capability:
// `requiredCapability({ retry: {} })` is `daemon.attach`, so the gate check
// below verifies exactly the attach capability and nothing wider. A token
// never widens policy (D-32-07): the gate still refuses what policy refuses.
export const DESKTOP_ATTACH_TOOL: unknown = Object.freeze({ retry: Object.freeze({}) });

// Structural subset of `CapabilityGate` (src/capability/gate.ts): only the
// check this path calls. The daemon passes its gate straight in.
export interface DesktopAttachGate {
  readonly check: (input: {
    readonly tool: unknown;
    readonly token: unknown;
    readonly sessionId: string;
  }) => { readonly ok: boolean };
}

export interface DesktopAttachRequest {
  readonly sessionId: string;
  readonly correlationId: string;
  readonly token: unknown;
  readonly admitted: boolean;
  readonly machinePresent: boolean;
  readonly attempts: readonly boolean[];
  readonly elapsedMs: number;
  // Defaults to now; a test injects its own. Never the raw token.
  readonly attachedAt?: string;
}

export type DesktopAttachOutcome =
  | { readonly ok: true; readonly response: AttachResponse; readonly record: DesktopAttachRecord }
  | { readonly ok: false; readonly refusal: DesktopToolResult };

// Loopback-only (U1 decision): the attach rides the control socket, an
// absolute socket path with no host portion. A scheme, a host:port, or a
// relative path is not loopback and never reaches the gate.
export function isLoopbackSocketTarget(target: string): boolean {
  return target.startsWith("/") && !target.includes(":");
}

// sha256 of the capability token (C16 `capabilityTokenHash` shape). The raw
// token is a secret: it never enters the receipt, a log line, or an audit
// line. Undefined when no token text was presented.
export function tokenHashOf(token: unknown): string | undefined {
  if (typeof token !== "string" || token.length === 0) {
    return undefined;
  }
  return createHash("sha256").update(token, "utf8").digest("hex");
}

// Sync decision for one attach: gate first (attach capability), then the
// probe rule, then the validated receipt. Either refusal carries a catalogue
// code only and lands 0 session bytes; refusal text is secret-free by
// construction (constants, hashes, and ids only).
export function decideDesktopAttach(
  gate: DesktopAttachGate | undefined,
  request: DesktopAttachRequest,
): DesktopAttachOutcome {
  const verdict = gate?.check({ tool: DESKTOP_ATTACH_TOOL, token: request.token, sessionId: request.sessionId });
  if (verdict === undefined || !verdict.ok) {
    return {
      ok: false,
      refusal: { code: "POLICY_DENIED", retryable: false, correlationId: request.correlationId },
    };
  }
  if (!attachProbeOk(request.attempts, request.elapsedMs)) {
    return { ok: false, refusal: refuseAttach(request.correlationId) };
  }
  const state = desktopState(
    { admitted: request.admitted, machinePresent: request.machinePresent },
    request.correlationId,
  );
  const tokenHash = tokenHashOf(request.token);
  if (tokenHash === undefined || !isTokenHash(tokenHash)) {
    return { ok: false, refusal: refuseAttach(request.correlationId) };
  }
  const validated = validateDesktopAttachRecord({
    sessionId: request.sessionId,
    correlationId: request.correlationId,
    schemaVersion: 1,
    admission: state.admission,
    label: state.label,
    attached: true,
    policyDecision: DESKTOP_ATTACH_POLICY_DECISION,
    timeoutMs: DESKTOP_ATTACH_TIMEOUT_MS,
    capabilityTokenHash: tokenHash,
    attachedAt: request.attachedAt ?? new Date().toISOString(),
  });
  if (!validated.ok) {
    return { ok: false, refusal: refuseAttach(request.correlationId) };
  }
  return {
    ok: true,
    response: {
      attached: true,
      policyDecision: DESKTOP_ATTACH_POLICY_DECISION,
      timeoutMs: DESKTOP_ATTACH_TIMEOUT_MS,
      correlationId: request.correlationId,
    },
    record: validated.record,
  };
}

export interface DesktopProbeReading {
  readonly attempts: readonly boolean[];
  readonly elapsedMs: number;
}

// Reads the session liveness seam `DESKTOP_ATTACH_PROBE_ATTEMPTS` times in a
// row. Every read is timeout-bounded by symbol; a bound that fires rejects
// with the catalogue code and the caller refuses fail-closed.
export async function probeDesktopTransport(
  readActive: () => boolean | Promise<boolean>,
): Promise<DesktopProbeReading> {
  const startedAt = performance.now();
  const attempts: boolean[] = [];
  for (let index = 0; index < DESKTOP_ATTACH_PROBE_ATTEMPTS; index += 1) {
    attempts.push(await withTimeout(Promise.resolve().then(readActive), DESKTOP_ATTACH_TIMEOUT_MS, "TOOL_TIMEOUT"));
  }
  return { attempts, elapsedMs: Math.round(performance.now() - startedAt) };
}

export interface DesktopAttachRouteInput {
  readonly gate: DesktopAttachGate | undefined;
  readonly sessionId: string;
  readonly correlationId: string;
  readonly token: unknown;
  // Phase 71 admits the image: the daemon passes true on this route, the
  // recorded phase decision, never a caller claim.
  readonly admitted: boolean;
  // No machine is present at attach time (scoped loading, slice F): the
  // machine loads on this attach, so the receipt records the pre-attach
  // presence and the next /desktop/state answers connected.
  readonly machinePresent: boolean;
  readonly readActive: () => boolean | Promise<boolean>;
}

// The daemon's call site for the attach route: gate (attach capability)
// before any probe, bounded probe, then the pure decision. No gate means no
// attach (fail closed); no probe evidence means the refusal path.
export async function runDesktopAttachRoute(input: DesktopAttachRouteInput): Promise<DesktopAttachOutcome> {
  const verdict = input.gate?.check({ tool: DESKTOP_ATTACH_TOOL, token: input.token, sessionId: input.sessionId });
  if (verdict === undefined || !verdict.ok) {
    return {
      ok: false,
      refusal: { code: "POLICY_DENIED", retryable: false, correlationId: input.correlationId },
    };
  }
  let probe: DesktopProbeReading;
  try {
    probe = await probeDesktopTransport(input.readActive);
  } catch {
    return { ok: false, refusal: refuseAttach(input.correlationId) };
  }
  return decideDesktopAttach(input.gate, {
    sessionId: input.sessionId,
    correlationId: input.correlationId,
    token: input.token,
    admitted: input.admitted,
    machinePresent: input.machinePresent,
    attempts: probe.attempts,
    elapsedMs: probe.elapsedMs,
  });
}
