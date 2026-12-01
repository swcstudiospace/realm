// The one machine-unavailable diagnostic (dual-host plan Step 4, n2 Unit U4,
// SPE-42373): a pure function returning the ONE diagnostic shape
// { code: "REALM_NOT_ACTIVE", reason, retryable }, mirroring the
// fail-closed mirror at src/runtime/desktop-attach.ts (refuseAttach). Every
// failure exit of src/autonogrammer/session.ts composes its refusal through
// this function rather than duplicating the shape, so the catalogue code is
// REALM_NOT_ACTIVE everywhere and cannot drift. Pure: no I/O, no
// environment access, no state.

import type { UnavailableMachineDiagnostic } from "./types.js";

export type { UnavailableMachineDiagnostic } from "./types.js";

// The machine-unavailable diagnostic for one refusal: exactly one catalogue
// code (REALM_NOT_ACTIVE), the caller-supplied reason text, and whether the
// caller may retry. The returned object is frozen: a diagnostic is a fact,
// not a draft.
export function unavailableMachineDiagnostic(
  reason: string,
  retryable: boolean,
): UnavailableMachineDiagnostic {
  return Object.freeze({ code: "REALM_NOT_ACTIVE" as const, reason, retryable });
}
