// The machine lifecycle controller (dual-host plan Step 4, n2 Unit U2,
// SPE-42340): the only machine-actuating state holder, one instance per
// machine id, over the frozen seven states of src/machine/states.ts.
//
// Rules enforced here:
//   - Strict transitions: every move is checked against the frozen table
//     (isTransitionAllowed) through the private commit() below, so no
//     caller can reach stopped or orphaned-reaped without the tree-reap
//     callback having run. An illegal move throws RealmError with code
//     POLICY_DENIED (retryable false) and changes nothing. The catalogue
//     is the single source of reason text (src/core/errors.ts), so the
//     reason always reads "The active policy denies this operation...";
//     the attempted edge is not embeddable in it. The from/to pair is
//     observable through the state and isTransitionAllowed, and tests
//     assert the code, retryable flag and refusal.
//   - Fail-closed-fast (q3): the start window expiry moves starting to
//     failed-to-start with code REALM_NOT_ACTIVE recorded as the failure
//     code. No attach or exec is permitted in failed-to-start (nor anywhere
//     except ready); assertReady() throws REALM_NOT_ACTIVE (retryable true)
//     unless the state is ready.
//   - Tree reaped before markStopped: the injected reap callback runs while
//     the instance is still in stopping, before the stopping -> stopped edge
//     commits. The callback is REQUIRED at construction — absent or
//     non-function, the constructor throws SCHEMA_INVALID — so a lifecycle
//     without reaping cannot be built. If the callback throws, the instance
//     stays in stopping; a retry of markStopped resumes.
//   - Orphan reap: reap() is the only path to orphaned-reaped (externally
//     killed owner). The tree callback runs first, then the state commits.
//     From disabled, stopped or orphaned-reaped, reap() is illegal.
//   - Teardown bound: markStopped (and stop) checks the elapsed stopping
//     time against TEARDOWN_TIMEOUT_MS (src/machine/bounds.ts, re-exported
//     from src/lifecycle/bounds.ts). Expiry stays in stopping and throws
//     REALM_STOPPING, so a retry resumes. The callback has not run yet.
//   - Isolation: all state is per instance. Two instances (even for the same
//     machine id) share nothing; there is no global or module-level state.
//   - No process.env, no I/O, no async. The clock is an injected argument
//     (now, default Date.now) so tests control time. The start window bound
//     is likewise an injected constructor argument (startWindowMs): the
//     per-operation machine timeouts are n5 OPEN-5, which does not block
//     this unit per n7; no numeric bound is invented here.

import { makeRealmError, type ErrorCode } from "../core/errors.js";
import { TEARDOWN_TIMEOUT_MS } from "./bounds.js";
import {
  isOrphanSource,
  isTransitionAllowed,
  type MachineState,
} from "./states.js";

export { isTransitionAllowed, MACHINE_STATES, MACHINE_TRANSITIONS, type MachineState } from "./states.js";

// The injected tree-reap callback: runs while the instance is still in its
// pre-committed state (stopping for markStopped, the orphan source for
// reap), before the next state commits. It receives the machine id of the
// instance that owns the tree.
export type ReapCallback = (machineId: string) => void;

// The constructor options. reap and startWindowMs are both required; now is
// the optional injectable clock.
export interface MachineLifecycleOptions {
  readonly reap: ReapCallback;
  readonly startWindowMs: number;
  readonly now?: () => number;
}

// A snapshot of one instance, for status readers (U6 consumes snapshots
// only and owns no state). failureCode holds REALM_NOT_ACTIVE once the
// start window has expired into failed-to-start, and is null otherwise.
export interface MachineSnapshot {
  readonly machineId: string;
  readonly state: MachineState;
  readonly failureCode: ErrorCode | null;
}

export class MachineLifecycle {
  private readonly machineId: string;
  private readonly reapTree: ReapCallback;
  private readonly startWindowMs: number;
  private readonly now: () => number;
  private state: MachineState = "disabled";
  private failureCode: ErrorCode | null = null;
  private startedAt: number | null = null;
  private stoppingAt: number | null = null;

  constructor(machineId: string, options: MachineLifecycleOptions) {
    if (typeof machineId !== "string" || machineId.length === 0) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    if ((options as unknown) === null || typeof (options as unknown) !== "object") {
      throw makeRealmError("SCHEMA_INVALID");
    }
    if (typeof options.reap !== "function") {
      throw makeRealmError("SCHEMA_INVALID");
    }
    if (
      typeof options.startWindowMs !== "number" ||
      !Number.isInteger(options.startWindowMs) ||
      options.startWindowMs < 1
    ) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    if (options.now !== undefined && typeof options.now !== "function") {
      throw makeRealmError("SCHEMA_INVALID");
    }
    this.machineId = machineId;
    this.reapTree = options.reap;
    this.startWindowMs = options.startWindowMs;
    this.now = options.now ?? Date.now;
  }

  // The current state. Only ever one of the seven frozen states.
  get current(): MachineState {
    return this.state;
  }

  // A snapshot: machine id, current state, and the recorded failure code.
  snapshot(): MachineSnapshot {
    return { machineId: this.machineId, state: this.state, failureCode: this.failureCode };
  }

  // disabled -> starting, recording the start instant for the window check.
  start(): MachineSnapshot {
    const snapshot = this.commit("starting");
    this.startedAt = this.now();
    return snapshot;
  }

  // starting -> ready, unless the start window has already expired: then
  // the instance goes to failed-to-start (REALM_NOT_ACTIVE recorded) and
  // this call throws that code instead.
  markReady(): MachineSnapshot {
    if (this.state === "starting" && this.startWindowExpired()) {
      this.moveToFailedToStart();
      throw makeRealmError("REALM_NOT_ACTIVE");
    }
    return this.commit("ready");
  }

  // Checks the start window: when starting and the injected window has
  // passed, commits starting -> failed-to-start, records REALM_NOT_ACTIVE
  // as the failure code and returns true. Otherwise changes nothing and
  // returns false. Idempotent: safe to call in any state.
  expireStartIfTimedOut(): boolean {
    if (this.state !== "starting" || !this.startWindowExpired()) {
      return false;
    }
    this.moveToFailedToStart();
    return true;
  }

  // The attach/exec gate for consumers (U4): returns only in ready. In
  // starting past the window it first commits failed-to-start; in every
  // non-ready state it throws REALM_NOT_ACTIVE (retryable true). No attach
  // or exec is permitted in failed-to-start, stopped or orphaned-reaped.
  assertReady(): void {
    if (this.state === "starting" && this.startWindowExpired()) {
      this.moveToFailedToStart();
    }
    if (this.state !== "ready") {
      throw makeRealmError("REALM_NOT_ACTIVE");
    }
  }

  // ready / failed-to-start -> stopping, recording the stopping instant.
  // A failed start passes through stopping; it never returns to disabled
  // directly.
  beginStop(): MachineSnapshot {
    const snapshot = this.commit("stopping");
    this.stoppingAt = this.now();
    return snapshot;
  }

  // stopping -> stopped, with the tree reaped first: the callback runs
  // while the state is still stopping, and only then does the edge commit.
  // If the callback throws, the state stays stopping and the error
  // propagates unchanged. If the teardown bound
  // (TEARDOWN_TIMEOUT_MS from src/machine/bounds.ts) has already passed,
  // the instance stays in stopping and this throws REALM_STOPPING, so a
  // retry resumes.
  markStopped(): MachineSnapshot {
    if (this.state !== "stopping") {
      throw makeRealmError("POLICY_DENIED");
    }
    if (this.stoppingAt !== null && this.now() - this.stoppingAt > TEARDOWN_TIMEOUT_MS) {
      throw makeRealmError("REALM_STOPPING");
    }
    this.reapTree(this.machineId);
    return this.commit("stopped");
  }

  // Full stop: ready / failed-to-start -> stopping -> stopped, tree reaped
  // before stopped commits. A reaping failure leaves the instance in
  // stopping; markStopped retries the reaping and the commit.
  stop(): MachineSnapshot {
    this.beginStop();
    return this.markStopped();
  }

  // The only path to orphaned-reaped (externally killed owner): the tree
  // callback runs first, then the state commits. Legal from starting,
  // ready, failed-to-start and stopping only; anywhere else (disabled,
  // stopped, orphaned-reaped) it throws POLICY_DENIED. No attach or exec is
  // permitted once orphaned-reaped.
  reap(): MachineSnapshot {
    if (!isOrphanSource(this.state)) {
      throw makeRealmError("POLICY_DENIED");
    }
    this.reapTree(this.machineId);
    return this.commit("orphaned-reaped");
  }

  // Commits one transition after the frozen-table check. Every public
  // method in this class moves only through here, so no caller can reach
  // stopped or orphaned-reaped without the tree-reap callback having run.
  // An illegal edge throws POLICY_DENIED and leaves state, failure code
  // and timestamps unchanged.
  private commit(to: MachineState): MachineSnapshot {
    if (!isTransitionAllowed(this.state, to)) {
      throw makeRealmError("POLICY_DENIED");
    }
    this.state = to;
    return this.snapshot();
  }

  // True once the injected start window has passed since the start instant.
  // Only meaningful in starting; outside it the answer is false.
  private startWindowExpired(): boolean {
    return this.startedAt !== null && this.now() - this.startedAt >= this.startWindowMs;
  }

  // Commits starting -> failed-to-start and records REALM_NOT_ACTIVE.
  private moveToFailedToStart(): void {
    this.commit("failed-to-start");
    this.failureCode = "REALM_NOT_ACTIVE";
  }
}
