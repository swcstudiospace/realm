// Dual-host status types (dual-host plan Step 5, n2 Unit U6, SPE-42374).
//
// The status surface carries two distinct facts: whether the realm session
// is active, and the machine state of the validated host context. A session
// can be realm-active with machineState "disabled" (the Omp dormant path:
// src/omp/extension.ts never reaches a machine) or "ready" (the
// Autonogrammer on-demand path, src/autonogrammer/session.ts, once the
// lifecycle in src/machine/lifecycle.ts reaches ready). "not-applicable"
// is a separate, deliberately distinct value: it means the machine question
// does not arise at all — the realm is not active, or the session carries
// no host context (hostId "" or "unlabelled", the same vocabulary as
// ValidatedHostIdentity in src/host-context/types.ts, where null/absent is
// unlabelled). "disabled" is never conflated with "not-applicable": an
// active session with a host context and no machine started reports
// "disabled", not "not-applicable".
//
// Types only: this module imports no value, reads no environment, and
// performs no I/O. MachineState is imported as a type only, so this module
// adds no runtime edge to src/machine/ or src/autonogrammer/.

import type { MachineState } from "../machine/states.js";

// The machine state as the status surface reports it: any of the frozen
// seven lifecycle states (src/machine/states.ts), plus "not-applicable"
// when there is no active realm or no host context.
export type StatusMachineState = MachineState | "not-applicable";

// The dual-host status of one session: realm activity and machine state as
// two distinct, separately assertable facts, plus the host context they
// were read for. `hostId` is the validated host identifier passed through
// unchanged, or "" / "unlabelled" when the session carries no host context.
export interface DualHostStatus {
  readonly realmActive: boolean;
  readonly machineState: StatusMachineState;
  readonly hostId: string;
}
