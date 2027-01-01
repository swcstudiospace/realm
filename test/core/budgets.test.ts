import { test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import {
  BUDGET_RANGES,
  BudgetExceededError,
  breachFor,
  resolveSessionBudgets,
  type BudgetDimension,
  type SessionBudgets,
} from "../../src/core/budgets.js";
import { makeRealmError, RealmError } from "../../src/core/errors.js";
import {
  validate,
  type BudgetsPolicy,
  type SchemaInvalidError,
  type ValidationResult,
} from "../../src/contract/validate.js";
import { HARDENING_PROFILE } from "../../src/runtime/hardening.js";
import { TOOL_CALL_TIMEOUT_MS } from "../../src/tools/dispatch.js";

function value<T>(result: ValidationResult<T>): T {
  if (!result.ok) {
    throw new Error(`expected a value, got ${result.error.message}`);
  }
  return result.value;
}

function rejection<T>(result: ValidationResult<T>): SchemaInvalidError {
  if (result.ok) {
    throw new Error("expected SCHEMA_INVALID, got a value");
  }
  return result.error;
}

const DIMENSIONS: readonly BudgetDimension[] = ["cpu", "memoryMb", "pids", "diskMb", "execWallMs", "writeBytesPerMin"];

function budgetsOf(fields: Omit<BudgetsPolicy, "softRatio"> & { softRatio?: number }): BudgetsPolicy {
  return { softRatio: 0.8, ...fields };
}

function sessionOf(dimension: BudgetDimension, asked: number): SessionBudgets {
  return { [dimension]: asked };
}

function maxOf(dimension: BudgetDimension): number {
  const max = BUDGET_RANGES[dimension].max;
  if (max === undefined) {
    throw new Error(`${dimension} has no maximum`);
  }
  return max;
}

function caught(run: () => unknown): unknown {
  try {
    run();
  } catch (error: unknown) {
    return error;
  }
  throw new Error("expected a throw");
}

// ---- policy schema -------------------------------------------------------------------------------------------------

void test("a policy with no budgets key loads with no budgets key: the defaults are unchanged", () => {
  const policy = value(validate("policy", {}));
  assert.equal(Object.hasOwn(policy, "budgets"), false);
  assert.deepEqual(Object.keys(policy).sort(), [
    "capabilityTokens",
    "credentialAllow",
    "egressAllow",
    "gitCredentials",
    "health",
    "isolation",
    "leases",
    "mode",
    "runtime",
    "sessionRefresh",
    "shellEnabled",
    "startupBudgetMs",
    "threads",
    "toolQueueMs",
    "warmPool",
    "workspaceRoots",
  ]);
});

void test("an empty budgets object gets the soft ratio default and nothing else", () => {
  assert.deepEqual(value(validate("policy", { budgets: {} })).budgets, { softRatio: 0.8 });
});

void test("a full valid budgets object round-trips", () => {
  const full = {
    cpu: 2,
    memoryMb: 512,
    pids: 128,
    diskMb: 4096,
    execWallMs: 10000,
    writeBytesPerMin: 1_048_576,
    softRatio: 0.5,
  };
  assert.deepEqual(value(validate("policy", { budgets: full })).budgets, full);
});

void test("the range edges are accepted", () => {
  for (const dimension of DIMENSIONS) {
    const range = BUDGET_RANGES[dimension];
    assert.equal(value(validate("policy", { budgets: { [dimension]: range.min } })).budgets?.[dimension], range.min);
    if (range.max !== undefined) {
      assert.equal(value(validate("policy", { budgets: { [dimension]: range.max } })).budgets?.[dimension], range.max);
    }
  }
});

void test("a budget outside its range is refused with SCHEMA_INVALID", () => {
  const cases: readonly (readonly [string, number])[] = [
    ["cpu", 0],
    ["cpu", 3],
    ["memoryMb", 64],
    ["memoryMb", 2048],
    ["pids", 8],
    ["pids", 1024],
    ["diskMb", 0],
    ["execWallMs", 999],
    ["execWallMs", 28001],
    ["writeBytesPerMin", 1023],
    ["softRatio", 0],
    ["softRatio", 1.5],
  ];
  for (const [key, bad] of cases) {
    const error = rejection(validate("policy", { budgets: { [key]: bad } }));
    assert.equal(error.code, "SCHEMA_INVALID", `${key}=${String(bad)}`);
  }
});

void test("a non-integer budget is refused, while a fractional softRatio is accepted", () => {
  // Each value is inside its dimension's range, so only the integer rule can refuse it.
  const fractional: readonly (readonly [string, number])[] = [
    ["cpu", 1.5],
    ["memoryMb", 128.5],
    ["pids", 32.5],
    ["diskMb", 1.5],
    ["execWallMs", 1000.5],
    ["writeBytesPerMin", 1024.5],
  ];
  for (const [key, bad] of fractional) {
    assert.equal(rejection(validate("policy", { budgets: { [key]: bad } })).code, "SCHEMA_INVALID", key);
  }
  assert.equal(rejection(validate("policy", { budgets: { cpu: "2" } })).code, "SCHEMA_INVALID");
  assert.equal(value(validate("policy", { budgets: { softRatio: 0.25 } })).budgets?.softRatio, 0.25);
  assert.equal(value(validate("policy", { budgets: { softRatio: 1 } })).budgets?.softRatio, 1);
});

void test("an unknown key inside budgets is refused", () => {
  assert.equal(rejection(validate("policy", { budgets: { gpu: 1 } })).code, "SCHEMA_INVALID");
});

// ---- the ranges are pinned to their other copies ---------------------------------------------------------------------

void test("BUDGET_RANGES caps match the hardening profile and the exec runner bound", () => {
  assert.equal(maxOf("cpu") * 1e9, HARDENING_PROFILE.nanoCpus);
  assert.equal(maxOf("memoryMb") * 1024 * 1024, HARDENING_PROFILE.memoryBytes);
  assert.equal(maxOf("pids"), HARDENING_PROFILE.pidsLimit);
  // The exec runner deadline is the tool call bound less the dispatcher's private runner margin (2000 ms).
  assert.equal(maxOf("execWallMs"), TOOL_CALL_TIMEOUT_MS - 2000);
});

void test("BUDGET_RANGES equal the minimum and maximum of the policy schema", () => {
  // The compiled test lives in dist/test/core, so three levels up is the repository root.
  const schemaPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "src", "core", "policy.schema.json");
  const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
    properties: { budgets: { properties: Record<string, { minimum?: number; maximum?: number } | undefined> } };
  };
  for (const dimension of DIMENSIONS) {
    const declared = schema.properties.budgets.properties[dimension];
    assert.ok(declared, dimension);
    assert.equal(declared.minimum, BUDGET_RANGES[dimension].min, `${dimension} minimum`);
    assert.equal(declared.maximum, BUDGET_RANGES[dimension].max, `${dimension} maximum`);
  }
});

// ---- resolveSessionBudgets -----------------------------------------------------------------------------------------

void test("no policy budgets and no session budgets resolve to no budgets", () => {
  assert.equal(resolveSessionBudgets(undefined, undefined), undefined);
});

void test("policy budgets with no session budgets resolve to the same object", () => {
  const policy = budgetsOf({ memoryMb: 512 });
  assert.equal(resolveSessionBudgets(policy, undefined), policy);
});

void test("a session may set a budget where the policy sets none (tightening no limit)", () => {
  assert.deepEqual(resolveSessionBudgets(undefined, { execWallMs: 5000 }), { execWallMs: 5000, softRatio: 0.8 });
});

void test("a session tightens per dimension and keeps the policy's other values and softRatio", () => {
  const policy = budgetsOf({ memoryMb: 1024, pids: 256, softRatio: 0.5 });
  assert.deepEqual(resolveSessionBudgets(policy, { memoryMb: 512 }), { memoryMb: 512, pids: 256, softRatio: 0.5 });
});

void test("a session value equal to the policy's is accepted", () => {
  assert.deepEqual(resolveSessionBudgets(budgetsOf({ execWallMs: 5000 }), { execWallMs: 5000 }), { execWallMs: 5000, softRatio: 0.8 });
});

void test("a session value above the policy's is refused with BUDGET_EXCEEDED carrying the breach", () => {
  const error = caught(() => resolveSessionBudgets(budgetsOf({ memoryMb: 512 }), { memoryMb: 1024 }));
  assert.ok(error instanceof BudgetExceededError);
  assert.ok(error instanceof RealmError);
  assert.equal(error.code, "BUDGET_EXCEEDED");
  assert.equal(error.retryable, false);
  assert.deepEqual(error.breach, { dimension: "memoryMb", level: "hard", limit: 512, observed: 1024, unit: "MiB" });
});

void test("a raise is refused for every dimension that has a policy value", () => {
  const policy = budgetsOf({ cpu: 1, pids: 64, diskMb: 100, execWallMs: 2000, writeBytesPerMin: 2048 });
  const raised: readonly (readonly [BudgetDimension, number, number])[] = [
    ["cpu", 1, 2],
    ["pids", 64, 128],
    ["diskMb", 100, 200],
    ["execWallMs", 2000, 3000],
    ["writeBytesPerMin", 2048, 4096],
  ];
  for (const [dimension, limit, asked] of raised) {
    assert.equal(policy[dimension], limit);
    const error = caught(() => resolveSessionBudgets(policy, sessionOf(dimension, asked)));
    assert.ok(error instanceof BudgetExceededError, dimension);
    assert.equal(error.breach.dimension, dimension);
    assert.equal(error.breach.level, "hard");
    assert.equal(error.breach.limit, limit);
    assert.equal(error.breach.observed, asked);
  }
});

void test("a session value out of range or not an integer is SCHEMA_INVALID, not a budget breach", () => {
  const bad: readonly SessionBudgets[] = [
    { cpu: 0 },
    { cpu: 3 },
    { memoryMb: 64 },
    { pids: 1024 },
    { execWallMs: 999 },
    { diskMb: 1.5 },
    { writeBytesPerMin: 10 },
  ];
  for (const session of bad) {
    const error = caught(() => resolveSessionBudgets(undefined, session));
    assert.ok(error instanceof RealmError, JSON.stringify(session));
    assert.equal(error.code, "SCHEMA_INVALID", JSON.stringify(session));
    assert.equal(error instanceof BudgetExceededError, false);
  }
  const notANumber = caught(() => resolveSessionBudgets(undefined, { cpu: "1" } as unknown as SessionBudgets));
  assert.ok(notANumber instanceof RealmError);
  assert.equal(notANumber.code, "SCHEMA_INVALID");
});

void test("an unknown session key is SCHEMA_INVALID", () => {
  const error = caught(() => resolveSessionBudgets(budgetsOf({}), { gpu: 1 } as unknown as SessionBudgets));
  assert.ok(error instanceof RealmError);
  assert.equal(error.code, "SCHEMA_INVALID");
});

void test("dimensions the session omits keep the policy's value", () => {
  const policy = budgetsOf({ cpu: 2, diskMb: 300 });
  assert.deepEqual(resolveSessionBudgets(policy, { diskMb: 100 }), { cpu: 2, diskMb: 100, softRatio: 0.8 });
});

// ---- breachFor -----------------------------------------------------------------------------------------------------

void test("no limit never breaches", () => {
  assert.equal(breachFor(undefined, "diskMb", 1e12), undefined);
  assert.equal(breachFor(budgetsOf({ pids: 64 }), "diskMb", 1e12), undefined);
});

void test("an observation below softRatio of the limit is no breach", () => {
  assert.equal(breachFor(budgetsOf({ diskMb: 100 }), "diskMb", 79.9), undefined);
});

void test("an observation at softRatio of the limit is soft", () => {
  assert.deepEqual(breachFor(budgetsOf({ diskMb: 100 }), "diskMb", 80), {
    dimension: "diskMb",
    level: "soft",
    limit: 100,
    observed: 80,
    unit: "MiB",
  });
});

void test("an observation exactly at the limit is soft; strictly over is hard", () => {
  assert.equal(breachFor(budgetsOf({ diskMb: 100 }), "diskMb", 100)?.level, "soft");
  assert.equal(breachFor(budgetsOf({ diskMb: 100 }), "diskMb", 100.01)?.level, "hard");
  assert.equal(breachFor(budgetsOf({ diskMb: 100 }), "diskMb", 5000)?.level, "hard");
});

void test("a softRatio of 1 has no soft band: nothing at the limit, hard over it", () => {
  const budgets = budgetsOf({ diskMb: 100, softRatio: 1 });
  assert.equal(breachFor(budgets, "diskMb", 99), undefined);
  assert.equal(breachFor(budgets, "diskMb", 100), undefined);
  assert.equal(breachFor(budgets, "diskMb", 101)?.level, "hard");
});

void test("the breach carries the unit of its dimension", () => {
  const budgets = budgetsOf({ cpu: 1, memoryMb: 128, pids: 32, diskMb: 1, execWallMs: 1000, writeBytesPerMin: 1024 });
  const units: Readonly<Record<BudgetDimension, string>> = {
    cpu: "cores",
    memoryMb: "MiB",
    pids: "pids",
    diskMb: "MiB",
    execWallMs: "ms",
    writeBytesPerMin: "bytes/min",
  };
  for (const dimension of DIMENSIONS) {
    const limit = budgets[dimension];
    assert.ok(limit !== undefined);
    assert.equal(breachFor(budgets, dimension, limit + 1)?.unit, units[dimension], dimension);
  }
});

// ---- the catalogue -------------------------------------------------------------------------------------------------

void test("BUDGET_EXCEEDED is in the catalogue and is not retryable", () => {
  const error = makeRealmError("BUDGET_EXCEEDED");
  assert.equal(error.code, "BUDGET_EXCEEDED");
  assert.equal(error.retryable, false);
  assert.ok(error.reason.length > 0);
});
