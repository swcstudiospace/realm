// The bounds on self-healing (Realm 20 E12). A sustained burn may run the existing bounded heal loop (src/doctor/heal.ts), but never
// freely: the burn must last for sustainedEvaluations consecutive evaluations, a session gets at most maxAttemptsPerWindow attempts in
// one rolling window, and each attempt is followed by cooldownMs of quiet. The governor only decides; it runs nothing. A decision to
// attempt is not an attempt until the caller commits it, so an attempt the caller then refuses to make (an unaudited admission, a
// session that is no longer bound) spends none of the budget.
//
// The budget outlives the session's registry entry: a destroy or a wedge reap followed by a fresh up is exactly the churn the cap and
// the cooldown bound, so the daemon prunes a session's budget only when it has aged out of the window (prune), never because the
// session left. The times are the caller's monotonic clock, so a wall clock that steps cannot reopen the cap or freeze the cooldown.
// Repeat failure escalates: when maxAttemptsPerWindow consecutive attempts leave the session unhealthy, or the cap is hit while the
// session still burns, the escalation latches (the caller raises it once) and no further attempt is made until a healthy verdict.

import type { HealthHealPolicy } from "../contract/validate.js";
import type { HealthVerdict } from "../observe/metrics.js";

export type HealSkipReason = "disabled" | "cooldown" | "window-cap" | "escalated";
export type HealWaitReason = "not-burning" | "not-sustained";

export type HealDecision =
  | { readonly action: "attempt" }
  | { readonly action: "wait"; readonly reason: HealWaitReason }
  | { readonly action: "skip"; readonly reason: HealSkipReason };

interface SessionBudget {
  // Consecutive evaluations whose verdict was burning.
  burning: number;
  // The times of the committed attempts still inside the window, oldest first.
  attempts: number[];
  // Consecutive committed attempts whose result was not healthy.
  failures: number;
  // True from the escalation until the verdict is healthy again.
  escalated: boolean;
}

export class HealGovernor {
  readonly #policy: HealthHealPolicy;
  readonly #windowMs: number;
  readonly #sessions = new Map<string, SessionBudget>();

  constructor(policy: HealthHealPolicy, windowMs: number) {
    this.#policy = policy;
    this.#windowMs = windowMs;
  }

  #budgetOf(sessionId: string): SessionBudget {
    let budget = this.#sessions.get(sessionId);
    if (budget === undefined) {
      budget = { burning: 0, attempts: [], failures: 0, escalated: false };
      this.#sessions.set(sessionId, budget);
    }
    return budget;
  }

  // Judges one evaluation. A verdict that is not burning ends the sustained run, so a flapping session never accumulates one.
  decide(sessionId: string, verdict: HealthVerdict, nowMs: number): HealDecision {
    const budget = this.#budgetOf(sessionId);
    if (verdict !== "burning") {
      budget.burning = 0;
      if (verdict === "healthy") {
        budget.failures = 0;
        budget.escalated = false;
      }
      return { action: "wait", reason: "not-burning" };
    }
    budget.burning += 1;
    if (!this.#policy.enabled) {
      return { action: "skip", reason: "disabled" };
    }
    if (budget.escalated) {
      return { action: "skip", reason: "escalated" };
    }
    if (budget.burning < this.#policy.sustainedEvaluations) {
      return { action: "wait", reason: "not-sustained" };
    }
    budget.attempts = budget.attempts.filter((at) => at > nowMs - this.#windowMs);
    if (budget.attempts.length >= this.#policy.maxAttemptsPerWindow) {
      return { action: "skip", reason: "window-cap" };
    }
    const last = budget.attempts[budget.attempts.length - 1];
    if (last !== undefined && nowMs - last < this.#policy.cooldownMs) {
      return { action: "skip", reason: "cooldown" };
    }
    return { action: "attempt" };
  }

  // Spends one attempt. The sustained run starts over, so the next attempt needs a fresh run of burning evaluations.
  commit(sessionId: string, nowMs: number): void {
    const budget = this.#budgetOf(sessionId);
    budget.attempts.push(nowMs);
    budget.burning = 0;
  }

  // Records how a committed attempt ended. Returns true when this result is the repeat failure that escalates (and latches it), so
  // the caller raises the escalation exactly once.
  recordResult(sessionId: string, healed: boolean): boolean {
    const budget = this.#budgetOf(sessionId);
    if (healed) {
      budget.failures = 0;
      return false;
    }
    budget.failures += 1;
    return budget.failures >= this.#policy.maxAttemptsPerWindow && this.escalate(sessionId);
  }

  // Latches the escalation. Returns true when it was not latched before.
  escalate(sessionId: string): boolean {
    const budget = this.#budgetOf(sessionId);
    if (budget.escalated) {
      return false;
    }
    budget.escalated = true;
    return true;
  }

  // Ends the sustained run without spending anything: the session was not in a state a heal may run against.
  reset(sessionId: string): void {
    this.#budgetOf(sessionId).burning = 0;
  }

  // Attempts committed for the session inside the window ending at nowMs.
  attemptsInWindow(sessionId: string, nowMs: number): number {
    return (this.#sessions.get(sessionId)?.attempts ?? []).filter((at) => at > nowMs - this.#windowMs).length;
  }

  // Drops the budget of every session with no attempt inside the window and no sustained run. A failure streak or a latched
  // escalation ends with it: a full window with no attempt is a fresh start, which is what lets a long-gone session's entry go.
  prune(nowMs: number): void {
    for (const [sessionId, budget] of this.#sessions) {
      budget.attempts = budget.attempts.filter((at) => at > nowMs - this.#windowMs);
      if (budget.attempts.length === 0 && budget.burning === 0) {
        this.#sessions.delete(sessionId);
      }
    }
  }
}
