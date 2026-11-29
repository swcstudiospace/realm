// Per-worktree graph states and root states (SPE-40639). PURE module: no imports, no I/O,
// no process.env, no clock. The allow-list table is internal; isLegalTransition answers
// membership only. It throws nothing and returns false for names outside the table, so the
// caller maps an illegal transition to SCHEMA_INVALID at its own edge.

export type GraphState =
  | "queued"
  | "running"
  | "waiting"
  | "reconciling"
  | "conflicted"
  | "paused"
  | "failed"
  | "completed";

export type RootState = "idle" | "progressing" | "conflicted" | "degraded" | "reconciled";

const GRAPH_STATE_SET: Readonly<Record<string, true>> = Object.freeze({
  queued: true,
  running: true,
  waiting: true,
  reconciling: true,
  conflicted: true,
  paused: true,
  failed: true,
  completed: true,
});

// Allow-list of per-worktree transitions. Terminal states have no outbound edges:
// failed retries through queued, completed has none.
const TRANSITIONS: Readonly<Record<GraphState, readonly GraphState[]>> = Object.freeze({
  queued: Object.freeze(["running", "paused", "failed"] as const),
  running: Object.freeze([
    "waiting",
    "reconciling",
    "conflicted",
    "paused",
    "failed",
    "completed",
  ] as const),
  waiting: Object.freeze(["running", "paused", "failed"] as const),
  reconciling: Object.freeze(["running", "conflicted", "failed", "completed"] as const),
  conflicted: Object.freeze(["reconciling", "paused", "failed"] as const),
  paused: Object.freeze(["queued", "running", "failed"] as const),
  failed: Object.freeze(["queued"] as const),
  completed: Object.freeze([] as const),
});

// Whether the transition from one worktree state to another is allow-listed. Names
// outside the table are illegal. Never throws.
export function isLegalTransition(from: GraphState, to: GraphState): boolean {
  if (GRAPH_STATE_SET[from] !== true || GRAPH_STATE_SET[to] !== true) {
    return false;
  }
  return TRANSITIONS[from].includes(to);
}
