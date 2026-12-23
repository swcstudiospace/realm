// The mapping over every legal (from, to) pair of graph-states.ts, so a new transition cannot ship unmapped.
// Imports the built state table: run `npm run build` first (CI runs script tests after the build).
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
// Fails loudly (rather than skipping) when dist/ is missing: a skip would report missing coverage as a pass.
const { isLegalTransition } = await import(new URL("../../dist/src/session/graph-states.js", import.meta.url));
const test = nodeTest;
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
  "waiting->failed": ["RESUME", "HOLD"],
  "reconciling->running": "noop",
  "reconciling->conflicted": ["BLOCK"],
  "reconciling->failed": ["HOLD"],
  "reconciling->completed": ["LAND"],
  "conflicted->reconciling": ["RESUME"],
  "conflicted->paused": "noop",
  "conflicted->failed": ["RESUME", "HOLD"],
  "paused->queued": ["REPROPOSE"],
  "paused->running": ["RESUME"],
  "paused->failed": ["RESUME", "HOLD"],
  "failed->queued": ["REPROPOSE"],
};

test("every legal pair maps as the adapter spec says", () => {
  const states = Object.keys(STATE_MAP);
  const legal = states.flatMap((from) => states.filter((to) => isLegalTransition(from, to)).map((to) => `${from}->${to}`));
  assert.deepEqual(legal.toSorted(), Object.keys(EXPECTED).toSorted());
  for (const [key, expected] of Object.entries(EXPECTED)) {
    const [from, to] = key.split("->");
    const plan = planKernelEvents({ from, to, kernelState: ["waiting", "paused", "conflicted", "failed"].includes(from) ? "held" : undefined }, AT);
    assert.deepEqual(plan.kind === "events" ? plan.events.map((event) => event.type) : plan.kind, expected, key);
  }
  assert.equal(planKernelEvents({ from: "completed", to: "running" }, AT).kind, "refused");
});

test("paused->running accounts for the kernel state", () => {
  assert.deepEqual(planKernelEvents({ from: "paused", to: "running", kernelState: "proposed" }, AT).events.map((e) => e.type), ["ACTIVATE"]);
  assert.deepEqual(planKernelEvents({ from: "paused", to: "running", kernelState: "held" }, AT).events.map((e) => e.type), ["RESUME"]);
  // Unknown kernel state for paused->running: refuse retryably, never guess RESUME.
  assert.equal(planKernelEvents({ from: "paused", to: "running" }, AT).kind, "refused");
  // Proposed only activates the documented held-from-proposed cases, not illegal moves.
  assert.equal(planKernelEvents({ from: "failed", to: "running", kernelState: "proposed" }, AT).kind, "refused");
  assert.equal(planKernelEvents({ from: "conflicted", to: "running", kernelState: "proposed" }, AT).kind, "refused");
  assert.deepEqual(planKernelEvents({ from: "waiting", to: "running", kernelState: "proposed" }, AT).events.map((e) => e.type), ["ACTIVATE"]);
  assert.equal(planKernelEvents({ from: "paused", to: "queued", kernelState: "proposed" }, AT).kind, "noop");
  // Crash-partial held->failed (RESUME applied, HOLD not yet): failed/paused->queued from active
  // must HOLD back to held before REPROPOSE (REPROPOSE alone is only valid from held).
  assert.deepEqual(planKernelEvents({ from: "failed", to: "queued", kernelState: "active" }, AT).events.map((e) => e.type), ["HOLD", "REPROPOSE"]);
  assert.deepEqual(planKernelEvents({ from: "paused", to: "queued", kernelState: "active" }, AT).events.map((e) => e.type), ["HOLD", "REPROPOSE"]);
  assert.equal(planKernelEvents({ from: "failed", to: "queued", kernelState: "active" }, AT).events[0].reason.includes("kind=failure"), true);
  // Gated snapshots: RESUME/REPROPOSE/hold-through-active are invalid from gated, so refuse.
  assert.equal(planKernelEvents({ from: "waiting", to: "failed", kernelState: "gated" }, AT).kind, "refused");
  assert.equal(planKernelEvents({ from: "waiting", to: "running", kernelState: "gated" }, AT).kind, "refused");
  assert.equal(planKernelEvents({ from: "failed", to: "queued", kernelState: "gated" }, AT).kind, "refused");
});

test("holds carry the cause and failures are marked", () => {
  const reasonOf = (from, to, cause) => planKernelEvents({ from, to, cause }, AT).events[0].reason;
  assert.equal(reasonOf("running", "waiting", "waiting on review"), "waiting on review");
  assert.equal(reasonOf("running", "paused"), "graph running->paused");
  assert.equal(reasonOf("reconciling", "failed", "worker exited 1"), "worker exited 1; kind=failure");
  // held -> failed re-holds through active so the failure replaces the earlier hold reason.
  assert.deepEqual(planKernelEvents({ from: "waiting", to: "failed", cause: "boom", kernelState: "held" }, AT).events.map((e) => e.type), ["RESUME", "HOLD"]);
  assert.equal(planKernelEvents({ from: "waiting", to: "failed", cause: "boom", kernelState: "held" }, AT).events[1].reason, "boom; kind=failure");
  // Unknown kernel state: RESUME would wedge forever if the hold came from proposed, so refuse retryably.
  assert.equal(planKernelEvents({ from: "waiting", to: "failed", cause: "boom" }, AT).kind, "refused");
  assert.equal(planKernelEvents({ from: "paused", to: "failed", cause: "boom" }, AT).kind, "refused");
  // Never activated: paused->failed from proven-proposed is a no-op, not an invented ACTIVATE+HOLD.
  assert.equal(planKernelEvents({ from: "paused", to: "failed", kernelState: "proposed" }, AT).kind, "noop");
  assert.equal(planKernelEvents({ from: "waiting", to: "failed", kernelState: "proposed" }, AT).kind, "noop");
});

test("node ids are collision-free", () => {
  assert.notEqual(deriveNodeId("g.1", "w"), deriveNodeId("g-1", "w"));
  assert.notEqual(deriveNodeId("g 1", "w"), deriveNodeId("g-1", "w"));
  assert.notEqual(deriveNodeId("g 1", "w"), deriveNodeId("g.1", "w"));
  assert.throws(() => deriveNodeId("", "w"), TypeError);
});

test("node ids carry no dots or whitespace", () => {
  assert.equal(deriveNodeId("g.1 x", "wt.2"), "g-2e1-20x/wt-2e2");
  assert.equal(deriveNodeId("g/w1", "w"), "g-2fw1/w"); // '/' inside a part is escaped, not a separator
  assert.ok(!/[.\s]/.test(deriveNodeId("g.1 x", "wt.2")));
});
