// Desktop attach backend (T310c slices E/F; blueprint §24; API-DesktopAttach 1.0.0).
// Pure values only: no environment, no filesystem, no timers, no process
// spawning. Every probe result is supplied by the caller from the existing
// seams (control socket, capability gate, audit chain), so this module orders
// and names what those seams already observe; it never re-probes on its own.
//
// NON-ADMISSION (ADR-0019, `sandbox/Dockerfile.desktop` §NON-ADMISSION): until
// a Phase 71+ change admits the image, every attach/input path refuses
// fail-closed and only the state answer is served. Scoped loading (slice F):
// Omp starts with no machine and reports `desktop disconnected`; the machine
// loads only on desktop connect in the same Realm, capability-driven.
// Fail-closed default (D4) holds on every path below: a violation stops closed
// with one catalogue-coded refusal and no partial write (AC-124).
//
// Contract pins: `docs/architecture/contracts/api-desktop-attach.yaml` 1.0.0
// (operations `desktopState`, `desktopAttach`, `desktopInput`); data contract
// `SC-DesktopAttach` v1.0.0 (`docs/data/contracts.md` C16, model
// `docs/data/models.md` §19, migration M-2026-012). Transport wiring is Phase
// 71+ work; this module is the handler logic that wiring will call, so the
// Express-grep conformance script reports no routes for this control-socket
// repo (as it does for the shipped `API-RealmControl`): logic conformance is
// proved by `test/runtime/desktop-attach.test.ts` instead.

import type { ErrorCode } from "../core/errors.js";

/** API-DesktopAttach 1.0.0 contract version this module implements. */
export const DESKTOP_CONTRACT_VERSION = "1.0.0";

/** Proof image this program advances (Phase 70 proof; slice E scope only). */
export const DESKTOP_PROOF_IMAGE = "localhost/realm-desktop-proof:phase70";

/** Admission values (`DesktopStateResponse.admission`; closed enum, C16). */
export type DesktopAdmission = "refused-until-phase-71" | "admitted";

/** Presence labels (`DesktopStateResponse.label`; exactly 1 of 2, NFR-A1-310c). */
export type DesktopLabel = "desktop disconnected" | "desktop connected";

/** API-DesktopAttach 1.0.0 `DesktopStateResponse` (GET /desktop/state, 200). */
export interface DesktopStateResponse {
  readonly admission: DesktopAdmission;
  readonly label: DesktopLabel;
  readonly correlationId: string;
}

/** API-DesktopAttach 1.0.0 `AttachResponse` (POST /desktop/attach, 200). */
export interface AttachResponse {
  readonly attached: boolean;
  readonly policyDecision: string;
  readonly timeoutMs?: number;
  readonly correlationId: string;
}

/** API-DesktopAttach 1.0.0 `ToolResult` (refusal shape, 409). */
export interface DesktopToolResult {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly correlationId: string;
}

/** What the caller observed about the desktop session (booleans only). */
export interface DesktopProbes {
  /** True only after a Phase 71+ change admits the image (ADR-0019). */
  readonly admitted: boolean;
  /** True only when a desktop machine is loaded in this Realm. */
  readonly machinePresent: boolean;
}

/** Persisted desktop-attach record (C16 `SC-DesktopAttach`, models.md §19). */
export interface DesktopAttachRecord {
  readonly sessionId: string;
  readonly correlationId?: string;
  readonly schemaVersion?: number;
  readonly admission?: DesktopAdmission;
  readonly label?: DesktopLabel;
  readonly attached?: boolean;
  readonly policyDecision?: string;
  readonly timeoutMs?: number;
  readonly capabilityTokenHash?: string;
  readonly attachedAt?: string;
}

/** Scoped-loading boot budget: start without a machine within 60 s (AC-119). */
export const DESKTOP_BOOT_BUDGET_MS = 60000;

/** Transport probe budget: 3 consecutive attempts within 30 s (AC-118). */
export const DESKTOP_PROBE_BUDGET = Object.freeze({ attempts: 3, timeoutMs: 30000 });

const ADMISSION_REFUSED: DesktopAdmission = "refused-until-phase-71";
const LABEL_DISCONNECTED: DesktopLabel = "desktop disconnected";
const LABEL_CONNECTED: DesktopLabel = "desktop connected";

// Retryable flags verbatim from `src/core/errors.ts` (ERROR_CATALOGUE):
// REALM_NOT_ACTIVE is retryable (the request can run once active);
// POLICY_DENIED is not (the caller holds no valid capability token).
const ATTACH_REFUSAL_CODE: ErrorCode = "REALM_NOT_ACTIVE";
const INPUT_REFUSAL_CODE: ErrorCode = "POLICY_DENIED";

// Answers the desktop admission and presence state without a machine
// (GET /desktop/state, AC-119): disconnected with no machine present, and the
// admission stays refused until a Phase 71+ change admits the image.
export function desktopState(probes: DesktopProbes, correlationId: string): DesktopStateResponse {
  if (!probes.admitted) {
    return { admission: ADMISSION_REFUSED, label: LABEL_DISCONNECTED, correlationId };
  }
  return {
    admission: "admitted",
    label: probes.machinePresent ? LABEL_CONNECTED : LABEL_DISCONNECTED,
    correlationId,
  };
}

// Refuses a live attach while NON-ADMISSION holds (POST /desktop/attach, 409;
// AC-117, R12): one catalogue code, 0 session bytes, audited by the caller.
export function refuseAttach(correlationId: string): DesktopToolResult {
  return { code: ATTACH_REFUSAL_CODE, retryable: true, correlationId };
}

// Refuses capability-less input injection (POST /desktop/input, 409; AC-120,
// threat X15 elevation): without a capability token carrying the input
// capability the injection lands 0 bytes.
export function refuseInput(correlationId: string): DesktopToolResult {
  return { code: INPUT_REFUSAL_CODE, retryable: false, correlationId };
}

// Whether the transport probe completes (AC-118): the last 3 attempts all
// landed and the window stayed within the 30 s budget. Anything else is not a
// completion, never a partial attach.
export function attachProbeOk(attempts: readonly boolean[], elapsedMs: number): boolean {
  if (elapsedMs > DESKTOP_PROBE_BUDGET.timeoutMs) {
    return false;
  }
  if (attempts.length < DESKTOP_PROBE_BUDGET.attempts) {
    return false;
  }
  return attempts.slice(-DESKTOP_PROBE_BUDGET.attempts).every((landed) => landed);
}

// Whether scoped-loading startup met its budget (AC-119, NFR-P1-310c): Omp
// starts with no machine within 60 s.
export function bootWithoutMachineOk(elapsedMs: number): boolean {
  return elapsedMs <= DESKTOP_BOOT_BUDGET_MS;
}

// Shape of `capabilityTokenHash` (C16): lowercase hex sha256 of the token.
// The raw token is a secret and is never persisted, logged, or audited.
export function isTokenHash(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

// Whether a text carries a token or secret value assignment. Refusals and
// state answers in this module are constants, so this is a self-gate for
// anything interpolated: labels, admission, codes and hashes carry none.
export function secretFree(text: string): boolean {
  return !/(token|secret|bearer|password|api[_-]?key)\s*[=:]/i.test(text);
}

const RECORD_KEYS: readonly (keyof DesktopAttachRecord)[] = [
  "sessionId",
  "correlationId",
  "schemaVersion",
  "admission",
  "label",
  "attached",
  "policyDecision",
  "timeoutMs",
  "capabilityTokenHash",
  "attachedAt",
];

// Validates a persisted desktop-attach record (C16, D-12 closed keys): unknown
// keys or mistyped members refuse with SCHEMA_INVALID, never coerced. A
// record failing validation is never written.
export function validateDesktopAttachRecord(
  input: unknown,
): { readonly ok: true; readonly record: DesktopAttachRecord } | { readonly ok: false; readonly code: ErrorCode } {
  const fail = { ok: false as const, code: "SCHEMA_INVALID" as ErrorCode };
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return fail;
  }
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(RECORD_KEYS as readonly string[]).includes(key)) {
      return fail;
    }
  }
  if (typeof record["sessionId"] !== "string" || record["sessionId"].length === 0) {
    return fail;
  }
  const optionalString = (key: string): boolean =>
    record[key] === undefined || typeof record[key] === "string";
  for (const key of ["correlationId", "policyDecision", "attachedAt"] as const) {
    if (!optionalString(key)) {
      return fail;
    }
  }
  if (record["schemaVersion"] !== undefined && record["schemaVersion"] !== 1) {
    return fail;
  }
  if (
    record["admission"] !== undefined &&
    record["admission"] !== "refused-until-phase-71" &&
    record["admission"] !== "admitted"
  ) {
    return fail;
  }
  if (
    record["label"] !== undefined &&
    record["label"] !== "desktop disconnected" &&
    record["label"] !== "desktop connected"
  ) {
    return fail;
  }
  if (record["attached"] !== undefined && typeof record["attached"] !== "boolean") {
    return fail;
  }
  if (record["timeoutMs"] !== undefined && typeof record["timeoutMs"] !== "number") {
    return fail;
  }
  if (record["capabilityTokenHash"] !== undefined && !isTokenHash(record["capabilityTokenHash"])) {
    return fail;
  }
  return { ok: true, record: input as DesktopAttachRecord };
}
