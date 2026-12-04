// Autonogrammer session types (dual-host plan Step 4, n2 Unit U4,
// SPE-42373): the shapes of the only machine-actuating path. Types only —
// the behavior lives in src/autonogrammer/session.ts and the one diagnostic
// shape in src/autonogrammer/diagnostics.ts. This module imports no value,
// reads no environment and performs no I/O.

import type { HostId } from "../host/types.js";
import type {
  MachineLifecycle,
  MachineSnapshot,
  ReapCallback,
} from "../machine/lifecycle.js";
import type { MachineInput } from "../validate/machine-input.js";

// The request to open a machine session. `host` is a validated host id from
// the closed table (src/host/types.ts) or "unlabelled"; the gate (U1,
// src/host-context/gate.ts) refuses every unlabelled claim. `optIn` is the
// explicit opt-in argument (only "1" opts in, per n3 option (C)) — an
// argument, never process.env: no module in this unit reads the environment.
// `input` is the machine input in its U5 shape (src/validate/machine-input.ts);
// requestMachine re-validates it before anything else. `timeoutMs` is the
// per-session bound: it becomes the lifecycle start window (U2) and the
// exec window, as injected values — no numeric bound is invented here.
export interface MachineSessionRequest {
  readonly host: HostId | "unlabelled";
  readonly optIn: string | undefined;
  readonly input: MachineInput;
  readonly timeoutMs: number;
}

// The injected construction options of requestMachine. `reap` is the
// tree-reap callback, REQUIRED and passed through to the MachineLifecycle
// (U2) constructor unchanged: a request without one fails closed with
// SCHEMA_INVALID from U2, never with a lifecycle that cannot reap. `now`
// is the optional injectable clock, passed through the same way.
export interface MachineSessionOptions {
  readonly reap: ReapCallback;
  readonly now?: () => number;
}

// The handle of one admitted session: the per-instance lifecycle (U2), the
// derived machine id, the validated input and the session bound. Every field
// is per instance — two handles share nothing, and tearing one down never
// touches the other. The lifecycle starts disabled: requestMachine never
// starts the container; the caller's start step is lifecycle.start()
// (disabled -> starting), made here on the handle.
export interface MachineSessionHandle {
  readonly lifecycle: MachineLifecycle;
  readonly machineId: string;
  readonly input: MachineInput;
  readonly timeoutMs: number;
}

// The ONE diagnostic shape of the machine-unavailable exits (mirroring
// src/runtime/desktop-attach.ts, refuseAttach): exactly one catalogue code,
// REALM_NOT_ACTIVE, plus the reason text and the retryable flag. Produced
// only by unavailableMachineDiagnostic (src/autonogrammer/diagnostics.ts)
// and composed into the exec failure below.
export interface UnavailableMachineDiagnostic {
  readonly code: "REALM_NOT_ACTIVE";
  readonly reason: string;
  readonly retryable: boolean;
}

// The supplied exec closure: runs the machine command against the validated
// input and returns its value. Injected by the caller, never a process spawn
// inside this unit. A runner that throws propagates unchanged: this unit
// never catches and swallows runner errors.
export type MachineExecRunner<TValue> = (input: MachineInput) => TValue;

// The outcome of execMachine: the runner's value on success, or the one
// diagnostic shape on refusal (a timeout is retryable false and names the
// expired window). A refused exec returns this failure — it does not throw —
// because the catalogue pins REALM_NOT_ACTIVE retryable true, so a thrown
// RealmError could never carry the retryable false of a timeout.
export type MachineExecResult<TValue = unknown> =
  | { readonly ok: true; readonly value: TValue }
  | ({ readonly ok: false } & UnavailableMachineDiagnostic);

// Re-exported so session consumers name the attach/teardown return shape
// through this module.
export type { MachineSnapshot };
