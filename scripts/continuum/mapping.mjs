// Realm graph transitions -> Graph Phase Continuum events (the estate adapter spec for Realm: kernel 1.0.0, phase
// machine 1.1.0). queued is proposed; running/reconciling are active; waiting/paused/conflicted/failed are held;
// completed is landed. Moves wholly inside active, held -> held and holds from proposed are documented no-ops.

export const STATE_MAP = Object.freeze({
  queued: "proposed",
  running: "active",
  waiting: "held",
  reconciling: "active",
  conflicted: "held",
  paused: "held",
  failed: "held",
  completed: "landed",
});

const ACTIVE = new Set(["running", "reconciling"]);
const HELD = new Set(["waiting", "paused", "conflicted", "failed"]);

// Continuum node ids carry no dots or whitespace.
export const deriveNodeId = (graphId, worktreeId) => [graphId, worktreeId].map((part) => part.replace(/[.\s]+/g, "-")).join("/");

/**
 * The kernel events for one graph transition. LAND carries an empty ref: the sender seeds the receipt first.
 * `kernelState` (the node's current kernel state, when known) disambiguates moves whose graph pair alone does
 * not: queued->paused is a no-op that leaves the kernel in proposed, so a following paused->running must
 * ACTIVATE, not RESUME (which is only valid from held).
 */
export function planKernelEvents({ from, to, cause, kernelState: stateArg }, at, kernelStateArg) {
  const kernelState = kernelStateArg ?? stateArg;
  const reason = cause ?? `graph ${from}->${to}`;
  const send = (event) => ({ kind: "events", events: [event] });
  const noop = (why) => ({ kind: "noop", why });
  if (from === "queued" && to === "running") return send({ type: "ACTIVATE", at });
  if (kernelState === "proposed" && to === "running") return send({ type: "ACTIVATE", at });
  if (kernelState === "proposed" && to === "queued") return noop(`${from} -> ${to} while proposed: already proposed`);
  if (to === "completed" && ACTIVE.has(from)) return send({ type: "LAND", at, evidenceRef: "" });
  if (HELD.has(from)) {
    if (((from === "waiting" || from === "paused") && to === "running") || (from === "conflicted" && to === "reconciling")) {
      return send({ type: "RESUME", at });
    }
    if ((from === "failed" || from === "paused") && to === "queued") return send({ type: "REPROPOSE", at, note: `graph ${from}->${to}` });
    if (HELD.has(to)) return noop(`held->held move ${from} -> ${to}: the kernel has no held->held edge`);
  }
  if (ACTIVE.has(from)) {
    if (to === "waiting" || to === "paused") return send({ type: "HOLD", at, reason });
    if (to === "conflicted") return send({ type: "BLOCK", at, reason });
    if (to === "failed") return send({ type: "HOLD", at, reason: `${reason}; kind=failure` });
    if (ACTIVE.has(to)) return noop(`intra-active move ${from} -> ${to}`);
  }
  if (from === "queued" && (to === "paused" || to === "failed")) {
    return noop(`${from} -> ${to} while proposed: the kernel has no HOLD or BLOCK from proposed`);
  }
  return { kind: "refused", why: `no kernel mapping for ${from} -> ${to}` };
}
