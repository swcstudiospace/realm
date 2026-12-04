// Dialect mapping between Realm graph states and fabric loop phases (Phase 77,
// D77-5). PURE module: no I/O, no process.env, no clock, no imports beyond the
// graph-states.ts types. The locked table lives here as data, mirrored in
// docs/integration/graph-states-mapping.md; it is not a runtime dependency on
// any other system. Realm has no Substrate/Swarm/ledger client: the binding
// is host-supplied data, validated for shape only (see the doc).

import type { GraphState, RootState } from "./graph-states.js";

// The fabric loop phases, plus the Realm-only marker for states with no fabric
// counterpart (Realm's own consistency verdicts).
export type LoopPhase = "discuss" | "plan" | "execute" | "verify" | "ship";

export type GraphTarget = LoopPhase | "realm-only";

// Locked mapping (77-CONTEXT.md, "Mapping table"): total over all 8 GraphStates.
export const GRAPH_PHASE_TARGET: Readonly<Record<GraphState, GraphTarget>> = Object.freeze({
  queued: "plan",
  running: "execute",
  waiting: "discuss",
  reconciling: "realm-only",
  conflicted: "realm-only",
  paused: "discuss",
  failed: "verify",
  completed: "ship",
});

// Locked mapping (77-CONTEXT.md, "Mapping table"): total over all 5 RootStates.
export const ROOT_PHASE_TARGET: Readonly<Record<RootState, GraphTarget>> = Object.freeze({
  idle: "plan",
  progressing: "execute",
  conflicted: "realm-only",
  degraded: "verify",
  reconciled: "ship",
});
