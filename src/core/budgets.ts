// Per-sandbox resource budgets (Realm 20, E15, SPE-51414): the pure model behind the policy key `budgets`. It holds the
// dimensions and their ranges, the rule that a session's budgets can only tighten the policy's, the soft/hard level of
// an observation, and the typed breach. Nothing here touches a file, a clock or a process: the seams that enforce a
// budget (the driver create resources, the exec wall bound, the workspace write handler, the disk usage walk) call into
// this module and report through src/budgets/report.ts.
//
// An absent budget means no limit. A policy with no `budgets` key resolves to undefined, and every seam then behaves as
// it did before the key existed.

import type { BudgetsPolicy } from "../contract/validate.js";
import { makeRealmError, RealmError } from "./errors.js";

// The six budget dimensions, in report order.
const BUDGET_DIMENSIONS = Object.freeze(["cpu", "memoryMb", "pids", "diskMb", "execWallMs", "writeBytesPerMin"] as const);
// One budget dimension name.
export type BudgetDimension = (typeof BUDGET_DIMENSIONS)[number];

// Soft breaches are events only; a hard breach is refused with BUDGET_EXCEEDED.
export type BudgetLevel = "soft" | "hard";

// The unit each dimension's limit and observation are expressed in.
const BUDGET_UNITS: Readonly<Record<BudgetDimension, string>> = Object.freeze({
  cpu: "cores",
  memoryMb: "MiB",
  pids: "pids",
  diskMb: "MiB",
  execWallMs: "ms",
  writeBytesPerMin: "bytes/min",
});

// The inclusive integer range of each dimension. A dimension with no max has no ceiling of its own. cpu, memoryMb and pids
// are capped by the container limits of the hardening profile (src/runtime/hardening.ts), and execWallMs by the exec runner
// bound (src/tools/dispatch.ts): a budget only tightens, so a value above those could never be honoured. These numbers are
// restated here and in src/core/policy.schema.json, and test/core/budgets.test.ts pins both copies to their sources.
export const BUDGET_RANGES: Readonly<Record<BudgetDimension, { readonly min: number; readonly max: number | undefined }>> = Object.freeze({
  cpu: { min: 1, max: 2 },
  memoryMb: { min: 128, max: 1024 },
  pids: { min: 32, max: 512 },
  diskMb: { min: 1, max: undefined },
  execWallMs: { min: 1000, max: 28_000 },
  writeBytesPerMin: { min: 1024, max: undefined },
});

// The soft threshold when the policy names a budgets object without softRatio: 80% of a hard limit.
export const DEFAULT_SOFT_RATIO = 0.8;

// The budgets a session asks for beside the policy's: each is a tightening of the policy's value, never a raise.
export type SessionBudgets = { readonly [D in BudgetDimension]?: number };

// One crossed limit: what was limited, how, the limit and the observed value, both in the dimension's unit.
export interface BudgetBreach {
  readonly dimension: BudgetDimension;
  readonly level: BudgetLevel;
  readonly limit: number;
  readonly observed: number;
  readonly unit: string;
}

// The typed refusal of a hard breach: the catalogue error BUDGET_EXCEEDED carrying the breach it refused. The breach is
// numbers and a closed vocabulary only, so it is safe to audit and to publish.
export class BudgetExceededError extends RealmError {
  declare readonly breach: BudgetBreach;

  constructor(breach: BudgetBreach) {
    super("BUDGET_EXCEEDED");
    this.breach = breach;
  }
}

// Builds the breach of a dimension at a level, with its unit.
export function breachOf(dimension: BudgetDimension, level: BudgetLevel, limit: number, observed: number): BudgetBreach {
  return { dimension, level, limit, observed, unit: BUDGET_UNITS[dimension] };
}

function inRange(dimension: BudgetDimension, value: unknown): value is number {
  const range = BUDGET_RANGES[dimension];
  return typeof value === "number" && Number.isInteger(value) && value >= range.min && (range.max === undefined || value <= range.max);
}

// The effective budgets of a session: the policy's, tightened by what the session asks for. A session value above the
// policy's value for its dimension is refused with BUDGET_EXCEEDED (a raise); a value outside the dimension's range, or a
// key that is not a dimension, is SCHEMA_INVALID. Where the policy sets no value for a dimension the session may set one
// (that tightens "no limit"). With no policy budgets and no session budgets the result is undefined: no budgets.
export function resolveSessionBudgets(policy: BudgetsPolicy | undefined, session: SessionBudgets | undefined): BudgetsPolicy | undefined {
  if (session === undefined) {
    return policy;
  }
  const asked: Readonly<Record<string, unknown>> = session;
  if (Object.keys(asked).some((key) => !(BUDGET_DIMENSIONS as readonly string[]).includes(key))) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const merged: { -readonly [D in BudgetDimension]?: number } = {};
  for (const dimension of BUDGET_DIMENSIONS) {
    const requested = asked[dimension];
    const ceiling = policy?.[dimension];
    if (requested === undefined) {
      if (ceiling !== undefined) {
        merged[dimension] = ceiling;
      }
      continue;
    }
    if (!inRange(dimension, requested)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
    if (ceiling !== undefined && requested > ceiling) {
      throw new BudgetExceededError(breachOf(dimension, "hard", ceiling, requested));
    }
    merged[dimension] = requested;
  }
  if (Object.keys(merged).length === 0 && policy === undefined) {
    return undefined;
  }
  return { ...merged, softRatio: policy?.softRatio ?? DEFAULT_SOFT_RATIO };
}

// The level an observation reaches against a limit, or undefined when it is under every threshold. Over the limit is hard;
// at or past softRatio of the limit is soft (a softRatio of 1 has no soft band). A dimension with no limit never breaches.
function levelOf(limit: number | undefined, observed: number, softRatio: number): BudgetLevel | undefined {
  if (limit === undefined) {
    return undefined;
  }
  if (observed > limit) {
    return "hard";
  }
  return softRatio < 1 && observed >= limit * softRatio ? "soft" : undefined;
}

// The breach an observation of a dimension makes against the budgets, or undefined when there is none.
export function breachFor(budgets: BudgetsPolicy | undefined, dimension: BudgetDimension, observed: number): BudgetBreach | undefined {
  const limit = budgets?.[dimension];
  const level = levelOf(limit, observed, budgets?.softRatio ?? DEFAULT_SOFT_RATIO);
  return limit === undefined || level === undefined ? undefined : breachOf(dimension, level, limit, observed);
}
