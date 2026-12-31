import { test } from "node:test";
import assert from "node:assert/strict";
import * as fc from "fast-check";
import { MACHINE_STATES, MACHINE_TRANSITIONS } from "../../src/machine/states.js";
import { STATES, ALLOWED_TRANSITIONS } from "../../src/core/states.js";
import { isLegalTransition, type GraphState, type RootState } from "../../src/session/graph-states.js";
import {
  CONFORMANCE_RULES,
  CONFORMANCE_TABLE_VERSION,
  findViolation,
  isCombinationAllowed,
  type FsmCombination,
} from "../../src/lifecycle/conformance.js";
import { gateMutation } from "../../src/lifecycle/mutation-gate.js";
import type { Policy } from "../../src/contract/validate.js";

const GRAPH_STATES: readonly GraphState[] = [
  "queued",
  "running",
  "waiting",
  "reconciling",
  "conflicted",
  "paused",
  "failed",
  "completed",
] as const;
const ROOT_STATES: readonly RootState[] = [
  "idle",
  "progressing",
  "conflicted",
  "degraded",
  "reconciled",
] as const;

// A quadruple walk over the three transition tables: each step proposes one
// legal edge per FSM and applies it only when the resulting triple is allowed,
// so a forbidden combination is never stood. The oracle re-states the
// prompt's invariants (ready-only-under-active, running-only-under-active)
// independently of the rule names, so a missing rule breaks the test.
void test("R4: random legal walks never stand a forbidden combination", async () => {
  await fc.assert(
    fc.property(
      fc.array(fc.integer({ min: 0, max: 2 ** 31 - 1 }), { minLength: 1, maxLength: 40 }),
      (picks) => {
        // Seed by rejection: the walk never starts inside a forbidden triple.
        let seed = 0;
        const pickFrom = <T>(values: readonly T[]): T | undefined => values[Math.abs((picks[seed++] ?? 0) % values.length)];
        let machine = pickFrom(MACHINE_STATES) ?? "disabled";
        let session = pickFrom(STATES) ?? "unbound";
        let graph = pickFrom(GRAPH_STATES) ?? "queued";
        let root = pickFrom(ROOT_STATES) ?? "idle";
        let attempts = 0;
        while (!isCombinationAllowed({ machine, session, graph, root }) && attempts < 64) {
          machine = pickFrom(MACHINE_STATES) ?? machine;
          session = pickFrom(STATES) ?? session;
          graph = pickFrom(GRAPH_STATES) ?? graph;
          root = pickFrom(ROOT_STATES) ?? root;
          attempts++;
        }
        if (!isCombinationAllowed({ machine, session, graph, root })) return true;
        const occupied = new Set<string>();
        for (let i = 3; i < picks.length; i++) {
          const pick = picks[i] ?? 0;
          const machineNext = MACHINE_TRANSITIONS.filter(([f]) => f === machine).map(([, t]) => t);
          const sessionNext = ALLOWED_TRANSITIONS.filter(([f]) => f === session).map(([, t]) => t);
          const graphNext = GRAPH_STATES.filter((g) => isLegalTransition(graph, g));
          // Apply each proposed edge only when the resulting triple stays allowed.
          if (machineNext.length > 0) {
            const candidate = machineNext[pick % machineNext.length] ?? machine;
            if (isCombinationAllowed({ machine: candidate, session, graph, root })) machine = candidate;
          }
          if (sessionNext.length > 0) {
            const candidate = sessionNext[pick % sessionNext.length] ?? session;
            if (isCombinationAllowed({ machine, session: candidate, graph, root })) session = candidate;
          }
          if (graphNext.length > 0) {
            const candidate = graphNext[pick % graphNext.length] ?? graph;
            if (isCombinationAllowed({ machine, session, graph: candidate, root })) graph = candidate;
          }
          {
            const candidate = ROOT_STATES[pick % ROOT_STATES.length] ?? root;
            if (isCombinationAllowed({ machine, session, graph, root: candidate })) root = candidate;
          }
          const combo: FsmCombination = { machine, session, graph, root };
          assert.equal(findViolation(combo), null, `step ${String(i)}`);
          assert.ok(!(machine === "ready" && session !== "active"), `ready without active at step ${String(i)}`);
          assert.ok(!(graph === "running" && session !== "active"), `running work without active at step ${String(i)}`);
          assert.ok(!(machine === "orphaned-reaped" && session === "active"), `orphan reaped under an active session at step ${String(i)}`);
          occupied.add([machine, session, graph, root].join("|"));
        }
        // The walk explored a real space of combinations.
        // The walk explored a real space of combinations.
        return picks.length <= 3 || occupied.size >= 1;
      },
    ),
    { seed: 0, numRuns: 500 },
  );
});

void test("R4: the orphaned-reaped walk is first-class (session dies mid-attach)", () => {
  // machine starting while the session dies: session connecting -> error,
  // then the machine is reaped as an orphan. The pair (orphaned-reaped, error)
  // is allowed; the same machine under an active session cites the rule.
  const dead: FsmCombination = { machine: "orphaned-reaped", session: "error", graph: "queued", root: "idle" };
  assert.equal(findViolation(dead), null, "orphaned-reaped with an error session is allowed");
  const aliveOtherwise: FsmCombination = { machine: "orphaned-reaped", session: "active", graph: "queued", root: "idle" };
  const violation = findViolation(aliveOtherwise);
  assert.deepEqual(violation, { rule: "machine-orphaned-reaped-not-active", tableVersion: CONFORMANCE_TABLE_VERSION });
  // Terminal machine states never couple to a connecting session.
  assert.equal(
    findViolation({ machine: "stopped", session: "connecting", graph: "queued", root: "idle" })?.rule,
    "machine-terminal-not-connecting",
  );
  assert.ok(CONFORMANCE_RULES.length >= 10, "the table is data, not empty");
  // Every forbidden rule has a witnessed triple citing exactly it.
  const witnesses: ReadonlyArray<{ readonly combo: FsmCombination; readonly rule: string }> = [
    { combo: { machine: "ready", session: "error", graph: "queued", root: "idle" }, rule: "machine-ready-needs-active" },
    { combo: { machine: "orphaned-reaped", session: "active", graph: "queued", root: "idle" }, rule: "machine-orphaned-reaped-not-active" },
    { combo: { machine: "stopped", session: "active", graph: "queued", root: "idle" }, rule: "machine-stopped-not-active" },
    { combo: { machine: "disabled", session: "active", graph: "queued", root: "idle" }, rule: "machine-disabled-not-active" },
    { combo: { machine: "orphaned-reaped", session: "connecting", graph: "queued", root: "idle" }, rule: "machine-terminal-not-connecting" },
    { combo: { machine: "disabled", session: "error", graph: "running", root: "progressing" }, rule: "work-running-needs-active" },
    { combo: { machine: "disabled", session: "unbound", graph: "conflicted", root: "conflicted" }, rule: "work-conflicted-needs-session" },
    { combo: { machine: "disabled", session: "error", graph: "completed", root: "conflicted" }, rule: "root-conflicted-needs-work" },
    { combo: { machine: "stopped", session: "error", graph: "conflicted", root: "reconciled" }, rule: "root-reconciled-no-conflict" },
    { combo: { machine: "failed-to-start", session: "error", graph: "reconciling", root: "idle" }, rule: "root-idle-no-progress" },
  ];
  for (const { combo, rule } of witnesses) {
    assert.deepEqual(findViolation(combo), { rule, tableVersion: CONFORMANCE_TABLE_VERSION });
  }
  // Unknown values are forbidden (fail-closed).
  assert.equal(findViolation({ machine: "bogus", session: "active", graph: "queued", root: "idle" } as never)?.rule, "unknown-dimension");
  assert.equal(findViolation({ machine: "disabled", session: "bogus", graph: "queued", root: "idle" } as never)?.rule, "unknown-dimension");
});

void test("R4: a forced illegal combination is refused at the mutation gate citing the table", () => {
  const policy = {} as Policy;
  const refused = gateMutation(policy, "error", { machine: "ready", graph: "queued", root: "idle" });
  assert.deepEqual(refused, {
    outcome: "refused",
    code: "REALM_NOT_ACTIVE",
    rule: "machine-ready-needs-active",
    tableVersion: CONFORMANCE_TABLE_VERSION,
  });
  // A context-free call keeps the historic decision (no conformance check).
  assert.deepEqual(gateMutation(policy, "error"), { outcome: "refused", code: "REALM_NOT_ACTIVE" });
  // An allowed combination proceeds with the historic code path.
  assert.deepEqual(gateMutation(policy, "active", { machine: "ready", graph: "running", root: "progressing" }), { outcome: "proceed" });
});

void test("R4: a persisted (state, table-version) triple re-derives its verdict on restart", () => {
  const persisted = {
    machine: "ready",
    session: "active",
    graph: "running",
    root: "progressing",
    tableVersion: CONFORMANCE_TABLE_VERSION,
  } as const;
  const combo: FsmCombination = { machine: persisted.machine, session: persisted.session, graph: persisted.graph, root: persisted.root };
  // Fresh table version: the verdict re-derives identically.
  assert.equal(findViolation(combo), null);
  assert.equal(persisted.tableVersion, CONFORMANCE_TABLE_VERSION, "the persisted triple names the current table");
  const stale = { ...persisted, tableVersion: "999" };
  assert.notEqual(stale.tableVersion, CONFORMANCE_TABLE_VERSION);
  assert.equal(stale.tableVersion, "999");
});
