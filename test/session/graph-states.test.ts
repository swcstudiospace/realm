// The graph state allow-list (SPE-40639). Pure-table pins: every allow-listed edge is
// accepted, and self-transitions, terminal exits and unknown names are rejected.
// The table itself throws nothing.

import assert from "node:assert/strict";
import { test } from "node:test";
import { isLegalTransition, type GraphState } from "../../src/session/graph-states.js";
import { testTimeout } from "../support/timing.js";

// The expected allow-list, stated independently of the module's internal table.
const EXPECTED: Readonly<Record<GraphState, readonly GraphState[]>> = {
  queued: ["running", "paused", "failed"],
  running: ["waiting", "reconciling", "conflicted", "paused", "failed", "completed"],
  waiting: ["running", "paused", "failed"],
  reconciling: ["running", "conflicted", "failed", "completed"],
  conflicted: ["reconciling", "paused", "failed"],
  paused: ["queued", "running", "failed"],
  failed: ["queued"],
  completed: [],
};

void test(
  "every allow-listed transition is accepted",
  testTimeout(30_000),
  () => {
    for (const [from, targets] of Object.entries(EXPECTED)) {
      for (const to of targets) {
        assert.equal(
          isLegalTransition(from as GraphState, to),
          true,
          `transition ${from} -> ${to} must be legal`,
        );
      }
    }
  },
);

void test(
  "illegal transitions are rejected: self-loops, terminal exits and unknown names",
  testTimeout(30_000),
  () => {
    // No state transitions to itself.
    for (const state of Object.keys(EXPECTED)) {
      assert.equal(
        isLegalTransition(state as GraphState, state as GraphState),
        false,
        `${state} -> ${state} is illegal`,
      );
    }
    // completed is terminal; failed retries only through queued.
    assert.equal(isLegalTransition("completed", "running"), false);
    assert.equal(isLegalTransition("completed", "queued"), false);
    assert.equal(isLegalTransition("failed", "running"), false);
    assert.equal(isLegalTransition("failed", "completed"), false);
    // A non-edge between live states is illegal.
    assert.equal(isLegalTransition("queued", "completed"), false);
    assert.equal(isLegalTransition("waiting", "reconciling"), false);
    // Unknown names are illegal, never thrown.
    assert.equal(isLegalTransition("bogus" as GraphState, "running"), false);
    assert.equal(isLegalTransition("queued", "bogus" as GraphState), false);
  },
);
