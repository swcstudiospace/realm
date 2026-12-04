// Dual-host status reader (dual-host plan Step 5, n2 Unit U6, SPE-42374).
//
// `dualHostStatus` reads snapshots only and owns no state: it takes the
// realm-active flag, the lifecycle snapshot (src/machine/lifecycle.ts,
// MachineSnapshot) and the host id as arguments, and returns the
// DualHostStatus (src/status/types.ts) describing them. It never drives a
// lifecycle, never starts or stops a machine, and never mutates its inputs.
// The lifecycle module is imported as a type only — there is no runtime
// import of src/machine/lifecycle.ts (or of any lifecycle behaviour), so
// this module cannot actuate a machine; a status read never needs one.
//
// Semantics (the status surface rules of n2 U6):
//   - realm-active with no machine (snapshot null/undefined, the Omp
//     dormant path) reports machineState "disabled";
//   - realm-active with a ready snapshot (the Autonogrammer path) reports
//     "ready"; any other snapshot state passes through unchanged;
//   - machineState "not-applicable" only when realmActive is false (the
//     session is disconnected) or the session carries no host context
//     (hostId "" or "unlabelled"). "disabled" (an active, host-context
//     session whose machine has not been started) is never reported as
//     "not-applicable", and the two values stay distinguishable by
//     construction: only the two no-context cases above produce
//     "not-applicable", every other active case produces the snapshot
//     state or "disabled".
//
// Doctor integration (read-only; src/doctor/checks.ts is not edited by
// this unit): the doctor desktop check stays final in report order
// (src/doctor/checks.ts:245-246 — `desktop` is the last item appended by
// runChecks) and its diagnostic code mirrors U4's REALM_NOT_ACTIVE: a
// configured desktop image fails with the refusal code from
// refuseAttach (src/doctor/checks.ts:861-883 — the refusal is read at
// line 863 and the fail branch is lines 866-872; refuseAttach carries
// ATTACH_REFUSAL_CODE "REALM_NOT_ACTIVE", src/runtime/desktop-attach.ts).
// Verified while writing this unit: the doctor admits a desktop image
// nowhere — isDesktopImageRef (src/doctor/checks.ts:66-75) is used only to
// refuse (line 866) and desktopState is always called with admitted false
// (line 864) — so there is no desktop-admission site to flag as a Wave-6
// do-not-ship blocker.

import type { MachineSnapshot } from "../machine/lifecycle.js";
import type { DualHostStatus } from "./types.js";

export type { DualHostStatus } from "./types.js";

// The dual-host status of one session, read from the given snapshot only.
// `snapshot` is the lifecycle snapshot to read, or null/undefined when no
// machine has been created for the session. `hostId` is the validated host
// identifier, or "" / "unlabelled" when the session carries no host
// context. Pure: two calls with the same arguments return equal statuses
// and neither the snapshot nor any other input is mutated.
export function dualHostStatus(
  realmActive: boolean,
  snapshot: MachineSnapshot | null | undefined,
  hostId: string,
): DualHostStatus {
  if (!realmActive || hostId === "" || hostId === "unlabelled") {
    return { realmActive, machineState: "not-applicable", hostId };
  }
  return { realmActive, machineState: snapshot?.state ?? "disabled", hostId };
}
