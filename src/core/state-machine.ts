import type { ErrorCode } from "./errors.js";
// RealmStateMachine (D-25, CORE-01). Wraps the frozen checkTransition and never
// redefines the table. A disallowed transition publishes one
// state.transition.rejected event citing the lifecycle contract version
// (Realm 20, E3, SPE-51388) and then throws, before anything changes. An
// allowed transition commits the state first and publishes exactly one event after.

import type { EventBus } from "./events.js";
import { LIFECYCLE_CONTRACT_VERSION } from "./lifecycle-contract.js";
import { INITIAL_STATE, checkTransition, type State } from "./states.js";

// The reason recorded for the unbound state before any workspace is bound.
export const INITIAL_REASON = "no workspace";

// The current state, the reason it was entered, when that transition was
// committed, and the lifecycle contract version the state machine runs under.
export interface StateSnapshot {
  readonly state: State;
  readonly reason: string;
  readonly lastTransitionAt: string;
  readonly contractVersion: string;
}

// The session's lifecycle state machine. It commits each allowed transition, then publishes one event for it.
export class RealmStateMachine {
  // The code held for the next transition: recoveredCode. A transition publishes it once and then holds none.
  private held: { recoveredCode?: ErrorCode } = {};
  private readonly sessionId: string;
  private readonly bus: EventBus;
  private readonly clock: () => Date;
  private state: State = INITIAL_STATE;
  private reason = INITIAL_REASON;
  private lastTransitionAt: string;

  constructor(sessionId: string, bus: EventBus, clock: () => Date = () => new Date()) {
    this.sessionId = sessionId;
    this.bus = bus;
    this.clock = clock;
    this.lastTransitionAt = clock().toISOString();
  }

  snapshot(): StateSnapshot {
    return {
      state: this.state,
      reason: this.reason,
      lastTransitionAt: this.lastTransitionAt,
      contractVersion: LIFECYCLE_CONTRACT_VERSION,
    };
  }

  // Holds the code of a start failure that a stale container's recovery replaced. The next transition carries it.
  holdRecoveredCode(code: ErrorCode): void {
    this.held = { ...this.held, recoveredCode: code };
  }

  // Throws the REALM_INVALID_TRANSITION error for a disallowed edge, including every
  // self-transition, and leaves state, reason, and time unchanged. The rejection is
  // published first, as one state.transition.rejected event citing the contract
  // version, so the refusal is on the record before the error propagates.
  transition(to: State, reason: string): StateSnapshot {
    const error = checkTransition(this.state, to);
    if (error !== null) {
      // Publish the refusal, but never let a listener error replace the
      // REALM_INVALID_TRANSITION error: the rejection's error contract is
      // the checkTransition result, and a listener throw must not mask it.
      // The bus still delivers to every listener before rethrowing, so
      // catching here preserves both delivery and the original error.
      // (The allowed path below is intentionally commit-first: the state
      // is committed before publishing, so a listener error there
      // propagates after the commit, as documented.)
      try {
        this.bus.publish({
          type: "state.transition.rejected",
          sessionId: this.sessionId,
          from: this.state,
          to,
          contractVersion: LIFECYCLE_CONTRACT_VERSION,
          at: this.clock().toISOString(),
        });
      } catch {
        // Listener errors never mask the rejection error; the refusal is
        // still on the record via the bus delivery above.
      }
      throw error;
    }
    const from = this.state;
    const at = this.clock().toISOString();
    this.state = to;
    this.reason = reason;
    this.lastTransitionAt = at;
    const codes = this.held;
    this.held = {};
    this.bus.publish({ type: "state.transition", sessionId: this.sessionId, from, to, reason, at, ...codes });
    return this.snapshot();
  }
}
