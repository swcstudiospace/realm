// The gated apply of the input path (Phase 72, SPE-41496): the ONLY
// machine-actuating step of src/input/. It dequeues queued input events
// FIFO and runs each through the injected runner — shaped like a U4
// execMachine runner (src/autonogrammer/session.ts: an injected closure,
// never a spawn here). A caller wiring the runner to execMachine gets the
// U4 lifecycle guarantee on top: input lands only when the session is
// admitted and ready, and exec errors surface as REALM_NOT_ACTIVE.
//
// Gate order, before any dequeue and before the runner ever runs:
//   1. U1 capability gate: the injected decision's machineAllowed false
//      throws POLICY_DENIED (retryable false) — gate-false never reaches
//      the queue's apply, and the runner is never called.
//   2. U6 lifecycle readiness: the injected status's machineState other
//      than "ready" throws REALM_NOT_ACTIVE (retryable true, per the
//      catalogue) — input applies only on a ready machine. The status is
//      the DualHostStatus the caller read from dualHostStatus (U6,
//      src/status/machine-status.ts); this unit reuses that type only and
//      never drives a lifecycle.
//
// Queue wait: before each event, the wait since its enqueue (injected
// clock) is checked against the bound (options.timeoutMs, default the
// queue's timeoutMs) with the U4 elapsed >= window semantics. A waited-out
// event throws TOOL_TIMEOUT (retryable true) and stays queued; events
// already applied stay applied, so a timeout mid-apply leaves the queue
// partially drained and the runner's applied prefix is the caller's
// record. At most `cap` events apply: the queue never holds more.
// Runner errors propagate unchanged: no silent catches anywhere here.
//
// No process.env, no I/O, no async. The clock is injected.

import { makeRealmError } from "../core/errors.js";
import type {
  ApplyInputOptions,
  InputQueue,
  InputRunner,
} from "./types.js";

export type {
  ApplyInputOptions,
  InputEvent,
  InputQueue,
  InputRunner,
} from "./types.js";

// Applies every queued event FIFO through the injected runner and returns
// the frozen runner values in order. Throws POLICY_DENIED when the gate is
// false and REALM_NOT_ACTIVE when the machine is not ready — both before
// any dequeue, with the runner never called and the queue untouched.
// Throws TOOL_TIMEOUT when an event has waited past the bound, leaving
// that event and everything behind it queued.
export function applyQueuedInput<TValue>(
  queue: InputQueue,
  runner: InputRunner<TValue>,
  options: ApplyInputOptions,
): readonly TValue[] {
  if (!options.decision.machineAllowed) {
    throw makeRealmError("POLICY_DENIED");
  }
  if (options.status.machineState !== "ready") {
    throw makeRealmError("REALM_NOT_ACTIVE");
  }
  if (typeof runner !== "function") {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const timeoutMs = options.timeoutMs ?? queue.timeoutMs;
  if (
    typeof timeoutMs !== "number" ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1
  ) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (options.now !== undefined && typeof options.now !== "function") {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const now: () => number = options.now ?? Date.now;
  const applied: TValue[] = [];
  for (;;) {
    const oldest = queue.peekTimed();
    if (oldest === undefined) {
      break;
    }
    if (now() - oldest.enqueuedAt >= timeoutMs) {
      throw makeRealmError("TOOL_TIMEOUT");
    }
    const event = queue.dequeue();
    if (event === undefined) {
      break;
    }
    applied.push(runner(event));
  }
  return Object.freeze(applied);
}
