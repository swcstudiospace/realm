import assert from "node:assert/strict";
import { test } from "node:test";
import { transition, type NodePhase, type PhaseEvent, type PhaseState } from "../../src/continuum/machine.js";

const AT = "2026-12-24T00:00:00.000Z";

const EVENTS: readonly PhaseEvent[] = [
  { type: "ACTIVATE" },
  { type: "GATE", question: "q" },
  { type: "GATE_APPROVE" },
  { type: "GATE_REJECT", reason: "no" },
  { type: "HOLD", reason: "wait" },
  { type: "BLOCK", reason: "stuck" },
  { type: "RESUME" },
  { type: "REPROPOSE" },
  { type: "LAND", evidenceRef: "ref" },
];

void test("the five states accept exactly the estate kernel's edges over the nine events", () => {
  const phases: Readonly<Record<PhaseState, NodePhase>> = {
    proposed: { state: "proposed" },
    active: { state: "active" },
    gated: { state: "gated", gateQuestion: "q" },
    held: { state: "held", holdOrigin: "active", holdReason: "wait" },
    landed: { state: "landed", evidenceRef: "ref" },
  };
  const edges = Object.values(phases).flatMap((phase) =>
    EVENTS.flatMap((event) => {
      const next = transition(phase, event, AT);
      return next === undefined ? [] : [`${phase.state} ${event.type} ${next.state}`];
    }),
  );
  assert.deepEqual(edges, [
    "proposed ACTIVATE active",
    "active GATE gated",
    "active HOLD held",
    "active BLOCK held",
    "active LAND landed",
    "gated GATE_APPROVE active",
    "gated GATE_REJECT held",
    "gated HOLD held",
    "gated BLOCK held",
    "held RESUME active",
    "held REPROPOSE proposed",
  ]);
});

void test("a hold out of a gate resumes to the same gate", () => {
  const gated: NodePhase = { state: "gated", gateQuestion: "ship it?" };
  for (const event of [{ type: "GATE_REJECT", reason: "no" }, { type: "HOLD", reason: "later" }] as const) {
    const held = transition(gated, event, AT);
    assert.ok(held);
    assert.deepEqual(transition(held, { type: "RESUME" }, AT), gated);
  }
});

void test("nothing leaves a hold before its not-before instant", () => {
  const notBefore = "2026-12-25T00:00:00.000Z";
  const held = transition({ state: "active" }, { type: "HOLD", reason: "cooldown", notBefore }, AT);
  assert.ok(held);
  assert.equal(transition(held, { type: "RESUME" }, AT), undefined);
  assert.equal(transition(held, { type: "REPROPOSE" }, AT), undefined);
  assert.deepEqual(transition(held, { type: "RESUME" }, notBefore), { state: "active" });
});
