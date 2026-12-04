// The dialect mapping table (Phase 77, D77-5). Pins: every GraphState and
// RootState value is a key of its table (so an unmapped future state fails),
// and every locked row matches the 77-CONTEXT.md table verbatim.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { GraphState, RootState } from "../../src/session/graph-states.js";
import {
  GRAPH_PHASE_TARGET,
  ROOT_PHASE_TARGET,
  type GraphTarget,
} from "../../src/session/graph-mapping.js";
import { testTimeout } from "../support/timing.js";

// Every value of each state union, stated independently of the mapped tables.
const ALL_GRAPH_STATES: readonly GraphState[] = [
  "queued",
  "running",
  "waiting",
  "reconciling",
  "conflicted",
  "paused",
  "failed",
  "completed",
];

const ALL_ROOT_STATES: readonly RootState[] = [
  "idle",
  "progressing",
  "conflicted",
  "degraded",
  "reconciled",
];

// The locked rows (77-CONTEXT.md, "Mapping table"), stated independently of
// the module's tables.
const EXPECTED_GRAPH: Readonly<Record<GraphState, GraphTarget>> = {
  queued: "plan",
  running: "execute",
  waiting: "discuss",
  reconciling: "realm-only",
  conflicted: "realm-only",
  paused: "discuss",
  failed: "verify",
  completed: "ship",
};

const EXPECTED_ROOT: Readonly<Record<RootState, GraphTarget>> = {
  idle: "plan",
  progressing: "execute",
  conflicted: "realm-only",
  degraded: "verify",
  reconciled: "ship",
};

void test(
  "every GraphState and RootState value is a key of its mapping table",
  testTimeout(30_000),
  () => {
    for (const state of ALL_GRAPH_STATES) {
      assert.equal(
        Object.hasOwn(GRAPH_PHASE_TARGET, state),
        true,
        `GraphState ${state} must be a key of GRAPH_PHASE_TARGET`,
      );
    }
    for (const state of ALL_ROOT_STATES) {
      assert.equal(
        Object.hasOwn(ROOT_PHASE_TARGET, state),
        true,
        `RootState ${state} must be a key of ROOT_PHASE_TARGET`,
      );
    }
  },
);

void test(
  "the locked mapping rows match verbatim",
  testTimeout(30_000),
  () => {
    assert.deepEqual(GRAPH_PHASE_TARGET, EXPECTED_GRAPH);
    assert.deepEqual(ROOT_PHASE_TARGET, EXPECTED_ROOT);
  },
);
