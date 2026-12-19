// The published FSM lifecycle contract (Realm 20, E3, SPE-51388). This module is the
// versioned, citable form of the frozen five-state table in src/core/states.ts
// (D-11, D-25): it imports STATES and ALLOWED_TRANSITIONS from there and never
// copies their literals, so the table stays the single source of truth and this
// contract cannot drift from it. Consumers cite the contract by id and version;
// a rejected transition names the version that rejected it (see
// src/core/state-machine.ts and the state.transition.rejected event).

import { ALLOWED_TRANSITIONS, INITIAL_STATE, isTransitionAllowed, STATES, type Edge, type State } from "./states.js";

// Daemon-plane states referenced by the programme mapping, anchored by value
// (not by position) so a reorder of STATES cannot silently remap the mapping.
// A rename or removal makes the lookup below throw at module load: the mapping fails loudly instead of going stale.
function stateByName(name: State): State {
  const found = STATES.find((s) => s === name);
  if (found === undefined) {
    throw new Error(`programme-state mapping anchors unknown daemon state: ${name}`);
  }
  return found;
}
const UNBOUND_STATE: State = stateByName("unbound");
const CONNECTING_STATE: State = stateByName("connecting");
const ACTIVE_STATE: State = stateByName("active");
const STOPPING_STATE: State = stateByName("stopping");

// The stable identifier of this contract, cited by transition verdicts and snapshots.
export const LIFECYCLE_CONTRACT_ID = "realm-lifecycle";

// The contract version. Bump only with a change to the published state set, edge
// set, or programme-plane mapping below; the state machine cites this version on
// every snapshot and every rejected transition.
export const LIFECYCLE_CONTRACT_VERSION = "1.0";

// One programme-plane lifecycle name from the Realm 20 plan.
export type ProgrammeStateName = "provisioning" | "bound" | "active" | "checkpointed" | "sealed";

// How one programme-plane name maps onto the daemon plane. `isDaemonState` is
// false when the name is not a daemon state at all (checkpointed is a marker on
// active, sealed is a passage through stopping to unbound).
export interface ProgrammeStateMapping {
  readonly programmeState: ProgrammeStateName;
  readonly daemonState: State;
  readonly isDaemonState: boolean;
  readonly meaning: string;
}

// Builds the mapping from an exhaustive literal: the parameter type is a
// complete Record, so omitting any of the five programme-plane names
// fails to compile instead of going absent at runtime behind a cast.
// The built map is asserted to carry exactly those five keys and frozen.
function freezeMap(
  entries: Readonly<Record<ProgrammeStateName, ProgrammeStateMapping>>,
): Readonly<Record<ProgrammeStateName, ProgrammeStateMapping>> {
  const keys = Object.keys(entries).sort();
  const expected = (["active", "bound", "checkpointed", "provisioning", "sealed"] as const).slice().sort();
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
    throw new Error("programme-state map must carry exactly the five plan names");
  }
  for (const entry of Object.values(entries)) {
    Object.freeze(entry);
  }
  return Object.freeze(entries);
}

// The programme-plane mapping. The plan names five lifecycle states; the daemon
// plane has only the frozen five of states.ts, and the honest mapping is:
// - provisioning is the daemon's connecting: the sandbox is being created.
// - bound is a bound workspace whose session is unbound: the binding is held,
//   the session has not started.
// - active is the daemon's active.
// - checkpointed is NOT a state: it is an orthogonal marker on active, set when
//   a checkpoint record exists for the session. The daemon state stays active.
// - sealed is terminal for the run: the session passes stopping -> unbound and
//   its records and checkpoints are retained.
export const PROGRAMME_STATE_MAP: Readonly<Record<ProgrammeStateName, ProgrammeStateMapping>> = freezeMap({
  provisioning: {
    programmeState: "provisioning",
    daemonState: CONNECTING_STATE,
    isDaemonState: true,
    meaning: "The sandbox is being provisioned; the daemon session is connecting.",
  },
  bound: {
    programmeState: "bound",
    daemonState: UNBOUND_STATE,
    isDaemonState: true,
    meaning: "A workspace binding is held, but the session has not started; the daemon session is unbound.",
  },
  active: {
    programmeState: "active",
    daemonState: ACTIVE_STATE,
    isDaemonState: true,
    meaning: "The session is running; the daemon session is active.",
  },
  checkpointed: {
    programmeState: "checkpointed",
    daemonState: ACTIVE_STATE,
    isDaemonState: false,
    meaning:
      "Not a daemon state: an orthogonal marker on active, set when a checkpoint record exists for the session.",
  },
  sealed: {
    programmeState: "sealed",
    daemonState: STOPPING_STATE,
    isDaemonState: false,
    meaning:
      "Terminal for the run: the session passes stopping to unbound, with its records and checkpoints retained.",
  },
});

// The published contract document: the frozen state set and edge set imported
// from states.ts, the initial state, and the programme-plane mapping.
export interface LifecycleContract {
  readonly id: typeof LIFECYCLE_CONTRACT_ID;
  readonly version: typeof LIFECYCLE_CONTRACT_VERSION;
  readonly states: typeof STATES;
  readonly transitions: readonly Edge[];
  readonly initialState: State;
  readonly programmeStates: Readonly<Record<ProgrammeStateName, ProgrammeStateMapping>>;
}

const CONTRACT: LifecycleContract = Object.freeze({
  id: LIFECYCLE_CONTRACT_ID,
  version: LIFECYCLE_CONTRACT_VERSION,
  states: STATES,
  transitions: ALLOWED_TRANSITIONS,
  initialState: INITIAL_STATE,
  programmeStates: PROGRAMME_STATE_MAP,
});

// Returns the frozen contract document. The same object is returned on every
// call; its state set and edge set are the states.ts exports themselves.
export function lifecycleContract(): LifecycleContract {
  return CONTRACT;
}

// The verdict of the contract on one proposed transition, citing the contract
// that decided it. Built on isTransitionAllowed, so it cannot disagree with
// the state machine's checkTransition.
export interface TransitionVerdict {
  readonly allowed: boolean;
  readonly contractId: typeof LIFECYCLE_CONTRACT_ID;
  readonly contractVersion: typeof LIFECYCLE_CONTRACT_VERSION;
  readonly from: State;
  readonly to: State;
}

// Returns the contract's verdict on the move from one state to the other.
export function transitionVerdict(from: State, to: State): TransitionVerdict {
  return Object.freeze({
    allowed: isTransitionAllowed(from, to),
    contractId: LIFECYCLE_CONTRACT_ID,
    contractVersion: LIFECYCLE_CONTRACT_VERSION,
    from,
    to,
  });
}

// The facts the programme-plane state of a session is derived from, beside its daemon state: whether the workspace binding is held
// (a workspace pin or registry entry exists for it), whether a checkpoint record exists for it, and whether a run of the session
// has ended with its records retained (a stop passed through stopping to unbound).
export interface ProgrammeFacts {
  readonly daemonState: State;
  readonly bindingHeld: boolean;
  readonly checkpointed: boolean;
  readonly runEnded: boolean;
}

// The programme-plane state a session is in now, or null when its facts name none of the five (an errored session, or an unbound
// one that was never bound and never ran). The mapping above is its definition: connecting is provisioning; active is active,
// or checkpointed when a checkpoint record exists (the orthogonal marker); stopping is sealed's passage; and unbound is sealed
// when a run ended with its records retained, bound when the binding is held and no run has ended, and none when neither, so
// "bound" and "never bound" are told apart by the binding fact, not by the daemon state they share.
export function programmeStateOf(facts: ProgrammeFacts): ProgrammeStateName | null {
  switch (facts.daemonState) {
    case CONNECTING_STATE:
      return "provisioning";
    case ACTIVE_STATE:
      return facts.checkpointed ? "checkpointed" : "active";
    case STOPPING_STATE:
      return "sealed";
    case UNBOUND_STATE:
      if (facts.runEnded) {
        return "sealed";
      }
      return facts.bindingHeld ? "bound" : null;
    default:
      return null;
  }
}
