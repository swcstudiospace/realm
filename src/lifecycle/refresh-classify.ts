// Probe-failure classifier for session refresh (pure, no I/O).
//
// Decides what a failed probe means: re-hydrate the runner in the still-listed
// sandbox, recreate the sandbox, or back off and re-probe later. Precedence is
// fixed: an unanswering gateway dominates (no action can run without it), then
// the identity-denial signature, then the sandbox listing.
import type { ErrorCode } from "../core/errors.js";
import type { ProbeResult } from "../core/ports.js";

// Shared forward name for the identity-denial code, fixed across refresh units.
// It is not yet in the error catalogue (src/core/errors.ts), so it is carried
// as this literal until the catalogue adopts it.
export const IDENTITY_DENIED = "IDENTITY_DENIED" as const;
export type IdentityDeniedCode = typeof IDENTITY_DENIED;

// A denial code the classifier understands: any catalogue code, plus the
// shared identity-denial literal. Only IDENTITY_DENIED forces a refresh; every
// other code leaves the decision to the gateway and listing signals.
export type DenialCode = ErrorCode | IdentityDeniedCode;

// The refresh decision: re-hydrate the runner ("hydrate"), recreate the
// sandbox ("refresh"), or back off and re-probe later ("transient").
export type RefreshDecision = "hydrate" | "refresh" | "transient";

// The probe-failure signals. Every field is optional: absent or null means the
// signal is unknown, and unknown signals resolve to "transient", never to a
// destructive action.
export interface ClassifyProbeFailureInput {
  // The probe result: "unhealthy" means the runner is dead. "healthy" means it
  // answers (no hydrate needed); "unknown" and null mean unparseable.
  readonly probeOutcome?: ProbeResult | "unknown" | null;
  // Whether the gateway answers. Anything but true (false, null, absent) means
  // gateway-down and resolves to "transient".
  readonly gatewayAnswers?: boolean | null;
  // Whether the sandbox is still listed. True with a dead runner means
  // "hydrate"; false means the sandbox-removed class and resolves to "refresh";
  // null or absent means unknown and resolves to "transient".
  readonly sandboxListed?: boolean | null;
  // The denial code attached to the probe failure, if any.
  readonly denialCode?: DenialCode | null;
}

// Classify a probe failure. Total: every input, including empty and unknown
// inputs, maps to exactly one decision. Precedence:
// 1. Gateway does not answer -> "transient" (dominates denial: without the
//    gateway neither refresh nor hydrate can run, so back off).
// 2. denialCode is IDENTITY_DENIED -> "refresh" (dominates a listed sandbox).
// 3. Sandbox listed with a dead runner -> "hydrate"; listed with any other
//    probe outcome -> "transient".
// 4. Sandbox not listed -> "refresh" (sandbox-removed class).
// 5. Anything else (unknown listing, unknown probe) -> "transient".
export function classifyProbeFailure(input: ClassifyProbeFailureInput): RefreshDecision {
  if (input.gatewayAnswers !== true) {
    return "transient";
  }
  if (input.denialCode === IDENTITY_DENIED) {
    return "refresh";
  }
  if (input.sandboxListed === true) {
    return input.probeOutcome === "unhealthy" ? "hydrate" : "transient";
  }
  if (input.sandboxListed === false) {
    return "refresh";
  }
  return "transient";
}
