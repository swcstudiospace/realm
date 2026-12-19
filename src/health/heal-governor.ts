// The bounds on self-healing (Realm 20 E12). A sustained burn may run the existing bounded heal loop (src/doctor/heal.ts), but never
// freely: the burn must last for sustainedEvaluations consecutive evaluations, a session gets at most maxAttemptsPerWindow attempts in
// one rolling window, and each attempt is followed by cooldownMs of quiet. The governor only decides; it runs nothing. A decision to
// attempt is not an attempt until the caller commits it, so an attempt the caller then refuses to make (an unaudited admission, a
// session that is no longer bound) spends none of the budget.

import type { HealthHealPolicy } from "../contract/validate.js";
import type { HealthVerdict } from "../observe/metrics.js";

export type HealSkipReason = "disabled" | "cooldown" | "window-cap";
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
      budget = { burning: 0, attempts: [] };
      this.#sessions.set(sessionId, budget);
    }
    return budget;
  }

  // Judges one evaluation. A verdict that is not burning ends the sustained run, so a flapping session never accumulates one.
  decide(sessionId: string, verdict: HealthVerdict, nowMs: number): HealDecision {
    const budget = this.#budgetOf(sessionId);
    if (verdict !== "burning") {
      budget.burning = 0;
      return { action: "wait", reason: "not-burning" };
    }
    budget.burning += 1;
    if (!this.#policy.enabled) {
      return { action: "skip", reason: "disabled" };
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

  // Ends the sustained run without spending anything: the session was not in a state a heal may run against.
  reset(sessionId: string): void {
    this.#budgetOf(sessionId).burning = 0;
  }

  // Attempts committed for the session inside the window ending at nowMs.
  attemptsInWindow(sessionId: string, nowMs: number): number {
    return (this.#sessions.get(sessionId)?.attempts ?? []).filter((at) => at > nowMs - this.#windowMs).length;
  }

  forget(sessionId: string): void {
    this.#sessions.delete(sessionId);
  }
}
