// Realm graph transitions -> Graph Phase Continuum events (the estate adapter spec for Realm: kernel 1.0.0, phase
// machine 1.1.0). queued is proposed; running/reconciling are active; waiting/paused/conflicted/failed are held;
// completed is landed. Moves wholly inside active, held -> held (except ->failed, which re-holds with
// kind=failure so the failure is not lost) and holds from proposed are documented no-ops.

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

// Continuum node ids carry no dots or whitespace. Unsafe characters are hex-escaped per UTF-8 byte
// ('-' -> "-2d", '.' -> "-2e", ' ' -> "-20"), so distinct ids can never collide after sanitising.
export const deriveNodeId = (graphId, worktreeId) =>
  [graphId, worktreeId]
    .map((part) => {
      if (typeof part !== "string" || part === "") throw new TypeError(`deriveNodeId: empty id part ${String(part)}`);
      return [...part]
        .map((ch) => (/[A-Za-z0-9_]/.test(ch) ? ch : [...new TextEncoder().encode(ch)].map((b) => `-${b.toString(16).padStart(2, "0")}`).join("")))
        .join("");
    })
    .join("/");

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
    // held -> failed must not lose the failure: the kernel has no held->held edge, so pass back through
    // active (RESUME, or ACTIVATE when the hold never activated the kernel) and HOLD with kind=failure,
    // which rewrites holdReason/holdOrigin instead of keeping the earlier hold's.
    if (to === "failed")
      return {
        kind: "events",
        events: [
          { type: kernelState === "proposed" ? "ACTIVATE" : "RESUME", at },
          { type: "HOLD", at, reason: `${reason}; kind=failure` },
        ],
      };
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
