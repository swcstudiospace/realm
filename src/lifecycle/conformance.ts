// The versioned cross-FSM conformance table (R4, Phase 80). PURE module: no I/O, no
// imports beyond the three FSM tables it judges. The machine/session/graph/root
// dimensions are the frozen families from src/machine/states.ts, src/core/states.ts
// and src/session/graph-states.ts; this module adds only the cross-FSM constraints
// that none of those tables can state alone: machine ready only when the session is
// active, an orphaned-reaped machine never serving an active session, work that runs
// only under an active session, and the root state consistent with its worktrees.
//
// The table is expressed as named forbidden rules (D80-2): a triple that no rule
// forbids is allowed, and a value outside the four families is forbidden (fail-closed).
// The desktop session state set is the machine dimension: display, input and viewer
// readiness are machine readiness (D80-5); no fourth state set exists.
//
// The mutation gate (src/lifecycle/mutation-gate.ts) consults this table when the
// caller supplies the machine/graph/root context; `findViolation` returns the rule
// name plus this table's version, so a refusal can cite it.

import { MACHINE_STATES, type MachineState } from "../machine/states.js";
import { STATES, type State } from "../core/states.js";
import type { GraphState, RootState } from "../session/graph-states.js";

// The table version: bump only with a plan that re-derives the rules.
export const CONFORMANCE_TABLE_VERSION = "1";

const GRAPH_STATES: readonly GraphState[] = Object.freeze([
  "queued",
  "running",
  "waiting",
  "reconciling",
  "conflicted",
  "paused",
  "failed",
  "completed",
]);
const ROOT_STATES: readonly RootState[] = Object.freeze([
  "idle",
  "progressing",
  "conflicted",
  "degraded",
  "reconciled",
]);

// One combination of the four FSM dimensions.
export interface FsmCombination {
  readonly machine: MachineState;
  readonly session: State;
  readonly graph: GraphState;
  readonly root: RootState;
}

// One rule of the forbidden-pattern table: the combination is forbidden when
// `forbidden` returns true. Rule names are stable: a refusal cites them.
export interface ConformanceRule {
  readonly name: string;
  readonly forbidden: (combination: FsmCombination) => boolean;
}

function isMachineState(value: unknown): value is MachineState {
  return typeof value === "string" && (MACHINE_STATES as readonly string[]).includes(value);
}

function isSessionState(value: unknown): value is State {
  return typeof value === "string" && (STATES as readonly string[]).includes(value);
}

function isGraphState(value: unknown): value is GraphState {
  return typeof value === "string" && (GRAPH_STATES as readonly string[]).includes(value);
}

function isRootState(value: unknown): value is RootState {
  return typeof value === "string" && (ROOT_STATES as readonly string[]).includes(value);
}

// The forbidden-pattern table, in citation order. Each rule names the first
// contradiction it models; a combination matching several rules cites the first.
export const CONFORMANCE_RULES: readonly ConformanceRule[] = Object.freeze([
  {
    name: "machine-ready-needs-active",
    forbidden: (c) => c.machine === "ready" && c.session !== "active",
  },
  {
    name: "machine-orphaned-reaped-not-active",
    forbidden: (c) => c.machine === "orphaned-reaped" && c.session === "active",
  },
  {
    name: "machine-stopped-not-active",
    forbidden: (c) => c.machine === "stopped" && c.session === "active",
  },
  {
    name: "machine-disabled-not-active",
    forbidden: (c) => c.machine === "disabled" && c.session === "active",
  },
  {
    name: "machine-terminal-not-connecting",
    forbidden: (c) => (c.machine === "stopped" || c.machine === "orphaned-reaped") && c.session === "connecting",
  },
  {
    name: "work-running-needs-active",
    forbidden: (c) => c.graph === "running" && c.session !== "active",
  },
  {
    name: "work-conflicted-needs-session",
    forbidden: (c) => c.graph === "conflicted" && (c.session === "unbound" || c.session === "connecting"),
  },
  {
    name: "root-conflicted-needs-work",
    forbidden: (c) => c.root === "conflicted" && c.graph === "completed",
  },
  {
    name: "root-reconciled-no-conflict",
    forbidden: (c) => c.root === "reconciled" && c.graph === "conflicted",
  },
  {
    name: "root-idle-no-progress",
    forbidden: (c) => c.root === "idle" && (c.graph === "running" || c.graph === "reconciling" || c.graph === "conflicted"),
  },
]);

// The first rule that forbids the combination, or null when it is allowed. A
// combination with a value outside its family is forbidden with the pseudo-rule
// `unknown-dimension`: fail-closed, never silent.
export function findViolation(combination: FsmCombination): {
  readonly rule: string;
  readonly tableVersion: typeof CONFORMANCE_TABLE_VERSION;
} | null {
  const { machine, session, graph, root } = combination;
  if (!isMachineState(machine) || !isSessionState(session) || !isGraphState(graph) || !isRootState(root)) {
    return { rule: "unknown-dimension", tableVersion: CONFORMANCE_TABLE_VERSION };
  }
  for (const rule of CONFORMANCE_RULES) {
    if (rule.forbidden(combination)) {
      return { rule: rule.name, tableVersion: CONFORMANCE_TABLE_VERSION };
    }
  }
  return null;
}

// True when the combination is allowed: every value is in-family and no rule fires.
export function isCombinationAllowed(combination: FsmCombination): boolean {
  return findViolation(combination) === null;
}
