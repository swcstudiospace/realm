import { test } from "node:test";
import assert from "node:assert/strict";
import { RealmError } from "../../src/core/errors.js";
import { createEventBus, type RealmEvent } from "../../src/core/events.js";
import {
  LIFECYCLE_CONTRACT_ID,
  LIFECYCLE_CONTRACT_VERSION,
  PROGRAMME_STATE_MAP,
  lifecycleContract,
  programmeStateOf,
  transitionVerdict,
} from "../../src/core/lifecycle-contract.js";
import { RealmStateMachine } from "../../src/core/state-machine.js";
import { ALLOWED_TRANSITIONS, STATES, type State } from "../../src/core/states.js";

const FIXED_TIME = "2026-10-21T09:30:00.000Z";

void test("the contract document carries the states.ts state set and edge set, by reference (SPE-51388)", () => {
  const contract = lifecycleContract();
  assert.equal(contract.id, "realm-lifecycle");
  assert.equal(contract.version, "1.0");
  assert.equal(contract.states, STATES, "the contract must import the state set, not copy it");
  assert.equal(contract.transitions, ALLOWED_TRANSITIONS, "the contract must import the edge set, not copy it");
  assert.deepEqual(contract.states, STATES);
  assert.deepEqual(contract.transitions, ALLOWED_TRANSITIONS);
  assert.equal(contract.initialState, "unbound");
  assert.ok(Object.isFrozen(contract), "the contract document is frozen");
  assert.ok(Object.isFrozen(contract.programmeStates), "the programme-plane mapping is frozen");
});

void test("the contract version is 1.0 and the ids are the published literals (SPE-51388)", () => {
  assert.equal(LIFECYCLE_CONTRACT_ID, "realm-lifecycle");
  assert.equal(LIFECYCLE_CONTRACT_VERSION, "1.0");
});

void test("PROGRAMME_STATE_MAP covers exactly the five plan names (SPE-51388)", () => {
  assert.deepEqual(Object.keys(PROGRAMME_STATE_MAP).sort(), [
    "active",
    "bound",
    "checkpointed",
    "provisioning",
    "sealed",
  ]);
  assert.equal(PROGRAMME_STATE_MAP.provisioning.daemonState, "connecting");
  assert.equal(PROGRAMME_STATE_MAP.bound.daemonState, "unbound");
  assert.equal(PROGRAMME_STATE_MAP.active.daemonState, "active");
  // checkpointed is not a state: it is a marker on active.
  assert.equal(PROGRAMME_STATE_MAP.checkpointed.isDaemonState, false);
  assert.equal(PROGRAMME_STATE_MAP.checkpointed.daemonState, "active");
  // sealed is the terminal passage stopping -> unbound, records retained.
  assert.equal(PROGRAMME_STATE_MAP.sealed.isDaemonState, false);
  assert.equal(PROGRAMME_STATE_MAP.sealed.daemonState, "stopping");
  assert.equal(lifecycleContract().programmeStates, PROGRAMME_STATE_MAP);
});

void test("transitionVerdict agrees with the frozen table and cites the contract (SPE-51388)", () => {
  assert.deepEqual(transitionVerdict("unbound", "connecting"), {
    allowed: true,
    contractId: "realm-lifecycle",
    contractVersion: "1.0",
    from: "unbound",
    to: "connecting",
  });
  assert.deepEqual(transitionVerdict("unbound", "active"), {
    allowed: false,
    contractId: "realm-lifecycle",
    contractVersion: "1.0",
    from: "unbound",
    to: "active",
  });
});

// A machine on a recording bus, with a fixed clock.
function recording(): { machine: RealmStateMachine; events: RealmEvent[] } {
  const bus = createEventBus();
  const events: RealmEvent[] = [];
  bus.subscribe((event) => {
    events.push(event);
  });
  const machine = new RealmStateMachine("session-1", bus, () => new Date(FIXED_TIME));
  return { machine, events };
}

function toActive(machine: RealmStateMachine): void {
  machine.transition("connecting", "creating container");
  machine.transition("active", "container running");
}

void test("the snapshot cites the lifecycle contract version (SPE-51388)", () => {
  const { machine } = recording();
  assert.equal(machine.snapshot().contractVersion, "1.0");
});

const ILLEGAL: readonly (readonly [State, State])[] = [
  ["unbound", "active"],
  ["active", "connecting"],
  ["active", "active"],
];

for (const [from, to] of ILLEGAL) {
  void test(`illegal ${from} -> ${to} throws, cites contract 1.0 on the rejection event, and changes nothing (SPE-51388)`, () => {
    const { machine, events } = recording();
    if (from === "active") {
      toActive(machine);
    }
    events.length = 0;
    const before = machine.snapshot();
    assert.throws(
      () => machine.transition(to, "rejected edge"),
      (error: unknown) => error instanceof RealmError && error.code === "REALM_INVALID_TRANSITION",
    );
    const rejected = events.filter((event) => event.type === "state.transition.rejected");
    assert.equal(events.length, 1, "exactly one event is published, the rejection");
    assert.equal(rejected.length, 1);
    assert.deepEqual(rejected[0], {
      type: "state.transition.rejected",
      sessionId: "session-1",
      from,
      to,
      contractVersion: "1.0",
      at: FIXED_TIME,
    });
    assert.deepEqual(machine.snapshot(), before, "state, reason, and time are unchanged on rejection");
    assert.equal(machine.snapshot().state, from);
  });
}

void test("a legal transition publishes no rejection event (SPE-51388)", () => {
  const { machine, events } = recording();
  machine.transition("connecting", "creating container");
  assert.equal(events.length, 1);
  assert.equal(events.filter((event) => event.type === "state.transition.rejected").length, 0);
  assert.equal(events[0]?.type, "state.transition");
});

void test("programmeStateOf derives every programme name from the daemon state and the three facts (FF-R-10)", () => {
  const facts = (daemonState: State, over: { bindingHeld?: boolean; checkpointed?: boolean; runEnded?: boolean } = {}) =>
    programmeStateOf({ daemonState, bindingHeld: false, checkpointed: false, runEnded: false, ...over });
  assert.equal(facts("connecting"), "provisioning");
  assert.equal(facts("active"), "active");
  assert.equal(facts("active", { checkpointed: true }), "checkpointed", "the checkpoint marker on active");
  assert.equal(facts("stopping"), "sealed");
  // "bound" and "never bound" share the daemon state unbound; the binding fact tells them apart.
  assert.equal(facts("unbound", { bindingHeld: true }), "bound");
  assert.equal(facts("unbound"), null, "never bound and never ran is no programme state");
  assert.equal(facts("unbound", { bindingHeld: true, runEnded: true }), "sealed", "a run ended with its records retained");
  assert.equal(facts("error"), null);
  // A checkpoint record on a session that is not active is not the checkpointed marker.
  assert.equal(facts("connecting", { checkpointed: true }), "provisioning");
  assert.equal(facts("unbound", { checkpointed: true, bindingHeld: true }), "bound");
});
