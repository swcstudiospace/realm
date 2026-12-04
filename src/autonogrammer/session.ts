// The Autonogrammer session path (dual-host plan Step 4, n2 Unit U4,
// SPE-42373): the only machine-actuating path, on demand, fail-closed-fast
// (q3). It composes the three frozen units and invents none of their rules:
//
//   1. validateMachineInput (U5, src/validate/machine-input.ts) runs FIRST:
//      a field error throws SCHEMA_INVALID — the only other code in this
//      module — and nothing else runs, so a refused request leaves no
//      partial state and executes 0 commands.
//   2. decideMachineAllowed (U1, src/host-context/gate.ts) runs second: on a
//      machineAllowed false decision the request throws RealmError with the
//      one catalogue code REALM_NOT_ACTIVE (retryable true, per the
//      catalogue in src/core/errors.ts), before any lifecycle exists. The
//      `machine not admitted: <reasonCode>` reason is carried by the one
//      diagnostic shape (unavailableMachineDiagnostic), because RealmError
//      admits no per-instance reason: its reason text and retryable flag
//      come only from the catalogue. U1's own throws (SCHEMA_INVALID on an
//      invalid opt-in, POLICY_DENIED on a forged table host) are U1's frozen
//      contract and propagate unchanged — never swallowed, never converted.
//   3. On admission the request CONSTRUCTS a MachineLifecycle (U2,
//      src/machine/lifecycle.ts) — it never starts the container. The reap
//      callback is REQUIRED passthrough (absent or non-function, the U2
//      constructor throws SCHEMA_INVALID) and startWindowMs is the request
//      timeoutMs. Starting is the caller's start step, lifecycle.start() on
//      the returned handle. The machine id is derived from the admitted
//      host, `machine-<host>`; each handle owns its lifecycle instance, so
//      sessions are isolated per instance.
//
// attachMachine and execMachine gate on the lifecycle ready state
// (assertReady): anywhere else the call throws REALM_NOT_ACTIVE, retryable
// true, and the runner/exec closure never runs. execMachine runs the
// supplied injected closure — never a process spawn here — and checks the
// elapsed time against the session timeoutMs with the lifecycle's
// expireStartIfTimedOut semantics (elapsed >= window): on expiry it returns
// the one diagnostic shape with retryable false, naming the expired window,
// and discards the value; it does not move the lifecycle. Runner errors
// propagate unchanged: no silent catches anywhere in this module.
//
// teardownMachine drives the lifecycle through beginStop + markStopped, so
// the tree is reaped (reap first) before stopping -> stopped commits. A
// teardown expiry throws REALM_STOPPING from the lifecycle and stays in
// stopping — not swallowed here — so a retry resumes. Teardown of an
// already terminal (stopped / orphaned-reaped) or never-started (disabled)
// handle releases nothing and returns the snapshot: teardown is idempotent
// and safe to call from a cleanup path.
//
// No process.env is read anywhere in this unit: the opt-in and the clock
// arrive as arguments. No new dependency. No async, no I/O.

import { makeRealmError } from "../core/errors.js";
import { decideMachineAllowed } from "../host-context/gate.js";
import {
  MachineLifecycle,
  type MachineLifecycleOptions,
  type MachineSnapshot,
  type ReapCallback,
} from "../machine/lifecycle.js";
import { validateMachineInput } from "../validate/machine-input.js";
import { unavailableMachineDiagnostic } from "./diagnostics.js";
import type {
  MachineExecResult,
  MachineExecRunner,
  MachineSessionHandle,
  MachineSessionOptions,
  MachineSessionRequest,
} from "./types.js";

export type {
  MachineExecResult,
  MachineExecRunner,
  MachineSessionHandle,
  MachineSessionOptions,
  MachineSessionRequest,
  UnavailableMachineDiagnostic,
} from "./types.js";
export { unavailableMachineDiagnostic } from "./diagnostics.js";

// Opens a machine session: validates the input, checks the U1 gate, and on
// admission constructs the per-session MachineLifecycle and returns its
// handle. Throws SCHEMA_INVALID on an input field error (or a missing reap
// callback, from U2), and RealmError REALM_NOT_ACTIVE (retryable true) when
// the machine is not admitted. Never starts the container: the returned
// lifecycle is disabled, and the caller's start step is lifecycle.start().
export function requestMachine(
  request: MachineSessionRequest,
  options: MachineSessionOptions,
): MachineSessionHandle {
  if ((request as unknown) === null || typeof request !== "object") {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const validated = validateMachineInput(request.input);
  if (!validated.ok) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const decision = decideMachineAllowed(
    { host: request.host === "unlabelled" ? null : request.host },
    request.optIn,
  );
  if (!decision.machineAllowed) {
    // The one diagnostic shape names the refusal; the thrown RealmError
    // carries the same single code, with the catalogue's reason and
    // retryable flag (RealmError admits no per-instance reason).
    const diagnostic = unavailableMachineDiagnostic(
      `machine not admitted: ${decision.reasonCode}`,
      true,
    );
    throw makeRealmError(diagnostic.code);
  }
  const machineId = `machine-${request.host}`;
  // Passed through unvalidated so the U2 constructor is the single enforcer
  // of the required reap callback: absent or non-function, it throws
  // SCHEMA_INVALID and no lifecycle exists.
  const reap = (options as MachineSessionOptions | null | undefined)?.reap as ReapCallback;
  const lifecycleOptions: MachineLifecycleOptions = {
    reap,
    startWindowMs: request.timeoutMs,
    ...((options as MachineSessionOptions | null | undefined)?.now === undefined ? {} : { now: options.now }),
  };
  const lifecycle = new MachineLifecycle(machineId, lifecycleOptions);
  return Object.freeze({
    lifecycle,
    machineId,
    input: validated.value,
    timeoutMs: request.timeoutMs,
  });
}

// Attaches to the session's machine: requires the lifecycle ready and
// returns its snapshot. Anywhere else (disabled, starting, failed-to-start,
// stopped, ...) the lifecycle's assertReady throws RealmError
// REALM_NOT_ACTIVE, retryable true, and no attach happens.
export function attachMachine(handle: MachineSessionHandle): MachineSnapshot {
  handle.lifecycle.assertReady();
  return handle.lifecycle.snapshot();
}

// Executes one closure on the ready machine: requires the lifecycle ready
// (a non-ready call throws REALM_NOT_ACTIVE, retryable true, and the runner
// never runs), then runs the injected runner with the validated input and
// checks the elapsed time against the session window with the lifecycle's
// expireStartIfTimedOut semantics (elapsed >= window). On expiry the value
// is discarded and the one diagnostic shape is returned with retryable
// false, naming the expired window; the lifecycle is left untouched. The
// clock is the injected `now` argument (default Date.now), as with U2.
export function execMachine<TValue>(
  handle: MachineSessionHandle,
  runner: MachineExecRunner<TValue>,
  now: () => number = Date.now,
): MachineExecResult<TValue> {
  handle.lifecycle.assertReady();
  const startedAt = now();
  const value = runner(handle.input);
  if (now() - startedAt >= handle.timeoutMs) {
    return {
      ok: false,
      ...unavailableMachineDiagnostic(
        `machine exec exceeded the ${String(handle.timeoutMs)}ms window`,
        false,
      ),
    };
  }
  return { ok: true, value };
}

// Tears the session's machine down: from ready / failed-to-start it goes
// stopping -> stopped with the tree reaped first (U2 markStopped), and from
// stopping it retries markStopped. A teardown expiry throws REALM_STOPPING
// from the lifecycle and stays in stopping — propagated, never swallowed.
// An already terminal or never-started handle releases nothing and returns
// its snapshot. Only this handle's lifecycle is touched: no other session
// is affected.
export function teardownMachine(handle: MachineSessionHandle): MachineSnapshot {
  const state = handle.lifecycle.current;
  if (state === "ready" || state === "failed-to-start") {
    handle.lifecycle.beginStop();
  }
  if (handle.lifecycle.current === "stopping") {
    return handle.lifecycle.markStopped();
  }
  return handle.lifecycle.snapshot();
}
