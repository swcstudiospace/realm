// The frozen seven-state machine table (dual-host plan Step 4, n2 Unit U2,
// SPE-42340): disabled, starting, ready, failed-to-start, stopping, stopped,
// orphaned-reaped. Pure data and pure checks only, following the pattern of
// src/core/states.ts: no lifecycle behavior, no I/O, no environment access.
//
// The table is closed: self-transitions are absent, so they are rejected, and
// no edge leaves stopped or orphaned-reaped (both are terminal for one
// MachineLifecycle instance; a new machine id gets a new instance). The four
// orphan edges are reachable only through the reap() path of
// src/machine/lifecycle.ts, after the injected tree-reap callback has run —
// the table alone never reaps anything.

// Every machine lifecycle state, in the order the transition table names them.
export const MACHINE_STATES = Object.freeze([
  "disabled",
  "starting",
  "ready",
  "failed-to-start",
  "stopping",
  "stopped",
  "orphaned-reaped",
] as const);
export type MachineState = (typeof MACHINE_STATES)[number];

// One allowed transition, as a from and to pair.
export type MachineEdge = readonly [from: MachineState, to: MachineState];

// Object.freeze is shallow. Each edge is frozen as well as the outer array,
// the same way ERROR_CATALOGUE freezes its entries in src/core/errors.ts.
function freezeEdges(edges: MachineEdge[]): readonly MachineEdge[] {
  for (const edge of edges) {
    Object.freeze(edge);
  }
  return Object.freeze(edges);
}

// The allowed-edge table, exactly these 10 edges:
//
//   disabled       -> starting         (start)
//   starting       -> ready            (the machine reports ready)
//   starting       -> failed-to-start  (the start window expires)
//   ready          -> stopping         (stop)
//   failed-to-start -> stopping        (explicit stop goes only through stopping;
//                                      a failed start never returns to disabled directly)
//   stopping       -> stopped          (tree reaped first; see lifecycle.ts)
//   starting       -> orphaned-reaped  (externally killed owner: reap() path only)
//   ready          -> orphaned-reaped  (externally killed owner: reap() path only)
//   failed-to-start -> orphaned-reaped (externally killed owner: reap() path only)
//   stopping       -> orphaned-reaped  (externally killed owner: reap() path only)
//
// stopped and orphaned-reaped have no outgoing edge: they are terminal for one
// instance. No attach or exec is permitted in either state (see assertReady in
// src/machine/lifecycle.ts, which throws REALM_NOT_ACTIVE unless the state is
// ready).
export const MACHINE_TRANSITIONS: readonly MachineEdge[] = freezeEdges([
  ["disabled", "starting"],
  ["starting", "ready"],
  ["starting", "failed-to-start"],
  ["ready", "stopping"],
  ["failed-to-start", "stopping"],
  ["stopping", "stopped"],
  ["starting", "orphaned-reaped"],
  ["ready", "orphaned-reaped"],
  ["failed-to-start", "orphaned-reaped"],
  ["stopping", "orphaned-reaped"],
]);

// True when the frozen transition table allows the move from one state to the other.
export function isTransitionAllowed(from: MachineState, to: MachineState): boolean {
  return MACHINE_TRANSITIONS.some(([f, t]) => f === from && t === to);
}
// The non-terminal states from which the owner was externally killed: the only
// sources of an orphaned-reaped edge that carry a machine tree to reap.
// disabled has no machine, and stopped / orphaned-reaped are already terminal.
const ORPHAN_SOURCES: Readonly<Partial<Record<MachineState, true>>> = Object.freeze({
  starting: true,
  ready: true,
  "failed-to-start": true,
  stopping: true,
});

// True when the current state may be reaped as an orphan (owner externally
// killed). Exported for the lifecycle's reap() path and its tests.
export function isOrphanSource(state: MachineState): boolean {
  return ORPHAN_SOURCES[state] === true;
}

