// The report of a budget breach (Realm 20, E15, SPE-51414): one audit line, one E19 event and one log line, in that order,
// and never a throw. A hard breach is also refused by the caller with BUDGET_EXCEEDED; a soft breach is this report and
// nothing else. The audit line carries only the closed vocabulary (the level and the dimension in the tool name, the
// catalogue code as the outcome) and a correlation id; the numbers (limit, observed, unit) ride on the event.

import type { AuditEntryInput } from "../audit/log.js";
import type { BudgetBreach } from "../core/budgets.js";
import type { EventEmitter } from "../events/emitter.js";
import { newCorrelationId } from "../observe/ids.js";
import type { Logger } from "../observe/logger.js";

export interface BudgetReporterOptions {
  readonly sessionId: string;
  // Appends one audit line for the session. It may throw (AUDIT_WRITE_FAILED); the report contains that and logs it, because
  // a hard breach is refused whether or not its audit line could be written.
  readonly audit: (entry: AuditEntryInput) => void;
  readonly events?: EventEmitter;
  readonly logger?: Logger;
}

export interface BudgetReporter {
  // Reports one breach under a correlation id (a fresh one when the caller has none).
  report(breach: BudgetBreach, correlationId?: string): void;
}

export function createBudgetReporter(options: BudgetReporterOptions): BudgetReporter {
  return {
    report(breach, correlationId = newCorrelationId()) {
      try {
        options.audit({
          sessionId: options.sessionId,
          tool: `budget.${breach.level}.${breach.dimension}`,
          outcome: breach.level === "hard" ? "BUDGET_EXCEEDED" : "ok",
          correlationId,
        });
      } catch {
        options.logger?.error("budget.audit_failed", { dimension: breach.dimension, budgetLevel: breach.level });
      }
      options.events?.emit({
        name: "realm.budget.breach",
        sessionId: options.sessionId,
        correlationId,
        payload: { dimension: breach.dimension, level: breach.level, limit: breach.limit, observed: breach.observed, unit: breach.unit },
      });
      options.logger?.warn("budget.breach", {
        sessionId: options.sessionId,
        dimension: breach.dimension,
        budgetLevel: breach.level,
        limit: breach.limit,
        observed: breach.observed,
      });
    },
  };
}
