// Dialect mapping between Realm graph states and fabric loop phases (Phase 77,
// D77-5). PURE module: no I/O, no process.env, no clock, no imports beyond the
// graph-states.ts types. The locked table lives here as data, mirrored in
// docs/integration/graph-states-mapping.md; it is not a runtime dependency on
// any other system. The binding is host-supplied data, validated for shape only
// (see the doc).
//
// Decision note (Phase 97, owner HITL 2026-12-14): the former rule recorded here,
// "Realm has no Substrate/Swarm/ledger client", is REVERSED for one read-only
// surface — lessons_search with source "substrate" runs against substrate's
// loopback MCP memory_search through src/knowledge/substrate.ts, on the daemon
// side only (docs/integration/substrate-bridge.md). This mapping module is
// unchanged by the reversal: it stays pure data, imports no client, and the
// graph/loop binding remains host-supplied. No Swarm or ledger client exists.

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
