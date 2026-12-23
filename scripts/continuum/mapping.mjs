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
export function planKernelEvents({ from, to, cause, kernelState }, at) {
  const reason = cause ?? `graph ${from}->${to}`;
  const send = (event) => ({ kind: "events", events: [event] });
  const noop = (why) => ({ kind: "noop", why });
  if (kernelState === "landed") return { kind: "refused", why: `no kernel mapping for ${from} -> ${to} from landed` };
  if (from === "queued" && to === "running") return send({ type: "ACTIVATE", at });
  // Only the documented held-from-proposed cases: a hold that never activated the kernel
  // (queued->paused, possibly then held->held) resumed by paused/waiting->running. A blanket
  // proposed->ACTIVATE for any from (failed/conflicted->running) would silently activate on
  // illegal graph transitions instead of refusing below.
  if (kernelState === "proposed" && to === "running" && (from === "paused" || from === "waiting")) return send({ type: "ACTIVATE", at });
  if (kernelState === "proposed" && to === "queued") return noop(`${from} -> ${to} while proposed: already proposed`);
  if (to === "completed" && ACTIVE.has(from)) return send({ type: "LAND", at, evidenceRef: "" });
  if (HELD.has(from)) {
    // Partially applied multi-event plan (crash after the RESUME/ACTIVATE of held->failed): the kernel is
    // already active, so re-planning RESUME would be refused forever. Plan only the remaining HOLD, and
    // treat the resume as already done when the target is an active state.
    if (kernelState === "active") {
      if (to === "failed") return send({ type: "HOLD", at, reason: `${reason}; kind=failure` });
      if (to === "running" || to === "reconciling") return noop(`${from} -> ${to} while active: resume already applied`);
      // Crash-partial held->failed (RESUME applied, HOLD not yet) followed by failed->queued, or a
      // replay whose snapshot is active: REPROPOSE alone is only valid from held, so HOLD back first.
      if ((from === "failed" || from === "paused") && to === "queued")
        return {
          kind: "events",
          events: [
            { type: "HOLD", at, reason: from === "failed" ? `${reason}; kind=failure` : reason },
            { type: "REPROPOSE", at, note: `graph ${from}->${to}` },
          ],
        };
    }
    if (((from === "waiting" || from === "paused") && to === "running") || (from === "conflicted" && to === "reconciling")) {
      // paused->running with unknown kernel state is ambiguous (queued->paused left it proposed,
      // running->paused left it held): guessing RESUME wedges in proposed forever. Refuse
      // retryably, like held->failed does, until the caller supplies kernelState.
      if (from === "paused" && to === "running" && kernelState === undefined)
        return { kind: "refused", why: `paused -> running requires kernelState (from ${from})` };
      // A gated snapshot has no RESUME transition (and RESUME from held/gated returns to gated,
      // not active): refuse like landed instead of wedging in drive().
      if (kernelState === "gated") return { kind: "refused", why: `no kernel mapping for ${from} -> ${to} from gated` };
      return send({ type: "RESUME", at });
    }
    if ((from === "failed" || from === "paused") && to === "queued") {
      if (kernelState === "gated") return { kind: "refused", why: `no kernel mapping for ${from} -> ${to} from gated` };
      // Unknown kernel state is ambiguous (queued->paused left it proposed, where REPROPOSE wedges in drive()):
      // refuse retryably like held->failed until the caller supplies kernelState.
      if (kernelState === undefined) return { kind: "refused", why: `${from} -> queued requires kernelState (from ${from})` };
      return send({ type: "REPROPOSE", at, note: `graph ${from}->${to}` });
    }
    // held -> failed must not lose the failure: the kernel has no held->held edge, so pass back through
    // active (RESUME, or ACTIVATE when the hold never activated the kernel) and HOLD with kind=failure,
    // which rewrites holdReason/holdOrigin instead of keeping the earlier hold's.
    if (to === "failed") {
      // Unknown kernel state: guessing RESUME wedges forever when the hold came from proposed
      // (queued->paused is a no-op in the kernel, so RESUME is refused there). Refuse retryably
      // and let the caller supply kernelState (send.mjs does, from the saved snapshot).
      if (kernelState === undefined) return { kind: "refused", why: `held -> failed requires kernelState (from ${from})` };
      // Never activated (e.g. queued->paused was a no-op in proposed): failing now is the same
      // as queued->failed while proposed — a no-op — not an invented ACTIVATE+HOLD through active,
      // which would record a hold-from-active for a node that never ran.
      if (kernelState === "proposed") return noop(`${from} -> ${to} while proposed: never activated, failure lost to a no-op is the queued->failed case`);
      // Gated: RESUME is invalid from gated, and RESUME from held with holdOrigin gated goes
      // back to gated, so the following HOLD would mis-record as the gated variant. Refuse.
      if (kernelState === "gated") return { kind: "refused", why: `no kernel mapping for ${from} -> ${to} from gated` };
      return {
        kind: "events",
        events: [
          { type: "RESUME", at },
          { type: "HOLD", at, reason: `${reason}; kind=failure` },
        ],
      };
    }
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
