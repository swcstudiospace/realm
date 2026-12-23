// The mapping over every legal (from, to) pair of graph-states.ts, so a new transition cannot ship unmapped.
// Imports the built state table: run `npm run build` first (CI runs script tests after the build).
import assert from "node:assert/strict";
import { test } from "node:test";
import { isLegalTransition } from "../../dist/src/session/graph-states.js";
import { STATE_MAP, deriveNodeId, planKernelEvents } from "./mapping.mjs";

const AT = "2026-12-23T00:00:00.000Z";

const EXPECTED = {
  "queued->running": ["ACTIVATE"],
  "queued->paused": "noop",
  "queued->failed": "noop",
  "running->waiting": ["HOLD"],
  "running->reconciling": "noop",
  "running->conflicted": ["BLOCK"],
  "running->paused": ["HOLD"],
  "running->failed": ["HOLD"],
  "running->completed": ["LAND"],
  "waiting->running": ["RESUME"],
  "waiting->paused": "noop",
  "waiting->failed": "noop",
  "reconciling->running": "noop",
  "reconciling->conflicted": ["BLOCK"],
  "reconciling->failed": ["HOLD"],
  "reconciling->completed": ["LAND"],
  "conflicted->reconciling": ["RESUME"],
  "conflicted->paused": "noop",
  "conflicted->failed": "noop",
  "paused->queued": ["REPROPOSE"],
  "paused->running": ["RESUME"],
  "paused->failed": "noop",
  "failed->queued": ["REPROPOSE"],
};

test("every legal pair maps as the adapter spec says", () => {
  const states = Object.keys(STATE_MAP);
  const legal = states.flatMap((from) => states.filter((to) => isLegalTransition(from, to)).map((to) => `${from}->${to}`));
  assert.deepEqual(legal.toSorted(), Object.keys(EXPECTED).toSorted());
  for (const [key, expected] of Object.entries(EXPECTED)) {
    const [from, to] = key.split("->");
    const plan = planKernelEvents({ from, to }, AT);
    assert.deepEqual(plan.kind === "events" ? plan.events.map((event) => event.type) : plan.kind, expected, key);
  }
  assert.equal(planKernelEvents({ from: "completed", to: "running" }, AT).kind, "refused");
});

test("paused->running accounts for the kernel state", () => {
  assert.deepEqual(planKernelEvents({ from: "paused", to: "running", kernelState: "proposed" }, AT).events.map((e) => e.type), ["ACTIVATE"]);
  assert.deepEqual(planKernelEvents({ from: "paused", to: "running", kernelState: "held" }, AT).events.map((e) => e.type), ["RESUME"]);
  assert.deepEqual(planKernelEvents({ from: "paused", to: "running" }, AT).events.map((e) => e.type), ["RESUME"]);
  assert.deepEqual(planKernelEvents({ from: "paused", to: "running" }, AT, "proposed").events.map((e) => e.type), ["ACTIVATE"]);
  assert.equal(planKernelEvents({ from: "paused", to: "queued", kernelState: "proposed" }, AT).kind, "noop");
});

test("holds carry the cause and failures are marked", () => {
  const reasonOf = (from, to, cause) => planKernelEvents({ from, to, cause }, AT).events[0].reason;
  assert.equal(reasonOf("running", "waiting", "waiting on review"), "waiting on review");
  assert.equal(reasonOf("running", "paused"), "graph running->paused");
  assert.equal(reasonOf("reconciling", "failed", "worker exited 1"), "worker exited 1; kind=failure");
});

test("node ids carry no dots or whitespace", () => {
  assert.equal(deriveNodeId("g.1 x", "wt.2"), "g-1-x/wt-2");
  assert.equal(deriveNodeId("realm-w5-conf-1", "wt-alpha"), "realm-w5-conf-1/wt-alpha");
});
