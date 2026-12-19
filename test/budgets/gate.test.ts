import { test } from "node:test";
import assert from "node:assert/strict";
import type { AuditEntryInput } from "../../src/audit/log.js";
import { createBudgetGate } from "../../src/budgets/gate.js";
import { createBudgetReporter, type BudgetReporter } from "../../src/budgets/report.js";
import type { BudgetForecast } from "../../src/budgets/report.js";
import { BudgetExceededError, type BudgetBreach } from "../../src/core/budgets.js";
import type { BudgetsPolicy } from "../../src/contract/validate.js";
import { makeRealmError, RealmError } from "../../src/core/errors.js";
import type { EventEmitter } from "../../src/events/emitter.js";
import type { Logger } from "../../src/observe/logger.js";

type EmitInput = Parameters<EventEmitter["emit"]>[0];

const MIB = 1024 * 1024;

function budgetsOf(fields: Omit<BudgetsPolicy, "softRatio"> & { softRatio?: number }): BudgetsPolicy {
  return { softRatio: 0.8, ...fields };
}

interface Rig {
  readonly reports: BudgetBreach[];
  readonly forecasts: BudgetForecast[];
  readonly reporter: BudgetReporter;
  readonly clock: { wall: number; mono: number };
  readonly gate: (budgets: BudgetsPolicy, extra?: Pick<Parameters<typeof createBudgetGate>[0], "measureDiskBytes">) => ReturnType<typeof createBudgetGate>;
}

function rig(): Rig {
  const reports: BudgetBreach[] = [];
  const forecasts: BudgetForecast[] = [];
  const clock = { wall: 1_000_000, mono: 0 };
  const reporter: BudgetReporter = {
    report(breach) {
      reports.push(breach);
    },
    forecast(forecast) {
      forecasts.push(forecast);
    },
  };
  return {
    reports,
    forecasts,
    reporter,
    clock,
    gate: (budgets, extra = {}) =>
      createBudgetGate({ budgets, reporter, nowMs: () => clock.wall, monotonicMs: () => clock.mono, ...extra }),
  };
}

async function rejectionOf(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error: unknown) {
    return error;
  }
  throw new Error("expected a rejection");
}

function thrownBy(run: () => void): unknown {
  try {
    run();
  } catch (error: unknown) {
    return error;
  }
  throw new Error("expected a throw");
}

// ---- writeBytesPerMin ----------------------------------------------------------------------------------------------

void test("writes under the limit pass and no breach is reported", () => {
  const { gate, reports } = rig();
  const g = gate(budgetsOf({ writeBytesPerMin: 10_000 }));
  g.checkWrite(1000);
  g.checkWrite(2000);
  assert.deepEqual(reports, []);
});

void test("a write that would take the minute past the limit is refused with one hard breach and is not counted", () => {
  const { gate, reports, clock } = rig();
  const g = gate(budgetsOf({ writeBytesPerMin: 10_000 }));
  g.checkWrite(5000);
  g.checkWrite(3500); // 8500: soft
  reports.length = 0;
  clock.wall += 1000;

  const error = thrownBy(() => {
    g.checkWrite(2000); // 10500: over
  });
  assert.ok(error instanceof BudgetExceededError);
  assert.equal(error.code, "BUDGET_EXCEEDED");
  assert.deepEqual(reports, [{ dimension: "writeBytesPerMin", level: "hard", limit: 10_000, observed: 10_500, unit: "bytes/min" }]);

  // The refused 2000 bytes are not in the window: 8500 + 1500 lands exactly on the limit, which still passes.
  g.checkWrite(1500);
  assert.equal(reports.filter((breach) => breach.level === "hard").length, 1);
});

void test("the rolling minute frees up after 60 seconds", () => {
  const { gate, clock } = rig();
  const g = gate(budgetsOf({ writeBytesPerMin: 10_000 }));
  g.checkWrite(10_000);
  clock.wall += 1000;
  assert.throws(() => {
    g.checkWrite(1);
  }, BudgetExceededError);
  clock.wall += 58_999; // 59.999 s after the first write
  assert.throws(() => {
    g.checkWrite(1);
  }, BudgetExceededError);
  clock.wall += 1; // 60 s after it
  g.checkWrite(10_000);
});

void test("crossing softRatio reports once per rise, and a fall below soft re-arms the report", () => {
  const { gate, reports, clock } = rig();
  const g = gate(budgetsOf({ writeBytesPerMin: 10_000 }));
  g.checkWrite(5000);
  assert.equal(reports.length, 0);
  g.checkWrite(3500); // 8500: soft
  assert.deepEqual(reports, [{ dimension: "writeBytesPerMin", level: "soft", limit: 10_000, observed: 8500, unit: "bytes/min" }]);
  g.checkWrite(500); // 9000: still soft, not reported again
  assert.equal(reports.length, 1);

  clock.wall += 60_000; // the window empties
  g.checkWrite(100); // below soft: re-arms
  assert.equal(reports.length, 1);
  g.checkWrite(8000); // 8100: soft again
  assert.equal(reports.length, 2);
  assert.equal(reports[1]?.level, "soft");
  assert.equal(reports[1].observed, 8100);
});

void test("with no writeBytesPerMin a write never throws and never reports", () => {
  const { gate, reports } = rig();
  const g = gate(budgetsOf({ execWallMs: 5000 }));
  g.checkWrite(Number.MAX_SAFE_INTEGER);
  g.checkWrite(Number.MAX_SAFE_INTEGER);
  assert.deepEqual(reports, []);
});

// ---- execWallMs ----------------------------------------------------------------------------------------------------

void test("runExec hands the runner the smaller of the default and the budget", async () => {
  const { gate } = rig();
  const seen: number[] = [];
  const run = (deadlineMs: number): Promise<string> => {
    seen.push(deadlineMs);
    return Promise.resolve("done");
  };
  assert.equal(await gate(budgetsOf({ execWallMs: 5000 })).runExec(28_000, run), "done");
  assert.equal(await gate(budgetsOf({ writeBytesPerMin: 2048 })).runExec(28_000, run), "done");
  assert.equal(await gate(budgetsOf({ execWallMs: 28_000 })).runExec(20_000, run), "done");
  assert.deepEqual(seen, [5000, 28_000, 20_000]);
});

void test("a TOOL_TIMEOUT under a budget below the default becomes a hard BUDGET_EXCEEDED and is reported", async () => {
  const { gate, reports, clock } = rig();
  const error = await rejectionOf(
    gate(budgetsOf({ execWallMs: 5000 })).runExec(28_000, () => {
      clock.mono += 5200;
      return Promise.reject(makeRealmError("TOOL_TIMEOUT"));
    }),
  );
  assert.ok(error instanceof BudgetExceededError);
  assert.equal(error.code, "BUDGET_EXCEEDED");
  assert.deepEqual(reports, [{ dimension: "execWallMs", level: "hard", limit: 5000, observed: 5200, unit: "ms" }]);
});

void test("a TOOL_TIMEOUT that arrives early is reported against the limit, never below it", async () => {
  const { gate, reports, clock } = rig();
  const error = await rejectionOf(
    gate(budgetsOf({ execWallMs: 5000 })).runExec(28_000, () => {
      clock.mono += 4000;
      return Promise.reject(makeRealmError("TOOL_TIMEOUT"));
    }),
  );
  assert.ok(error instanceof BudgetExceededError);
  assert.equal(reports[0]?.observed, 5000);
  assert.equal(reports[0].limit, 5000);
});

void test("a TOOL_TIMEOUT when the budget is not below the default is rethrown unchanged and not reported", async () => {
  const { gate, reports } = rig();
  const original = makeRealmError("TOOL_TIMEOUT");
  for (const budgets of [budgetsOf({ execWallMs: 28_000 }), budgetsOf({ writeBytesPerMin: 2048 })]) {
    const error = await rejectionOf(gate(budgets).runExec(28_000, () => Promise.reject(original)));
    assert.equal(error, original);
  }
  assert.deepEqual(reports, []);
});

void test("any other error is rethrown unchanged and not reported", async () => {
  const { gate, reports } = rig();
  const failure = makeRealmError("POLICY_DENIED");
  assert.equal(await rejectionOf(gate(budgetsOf({ execWallMs: 5000 })).runExec(28_000, () => Promise.reject(failure))), failure);
  const plain = new Error("boom");
  assert.equal(await rejectionOf(gate(budgetsOf({ execWallMs: 5000 })).runExec(28_000, () => Promise.reject(plain))), plain);
  assert.deepEqual(reports, []);
});

void test("a run that finishes between softRatio of the limit and the limit reports one soft breach and returns its value", async () => {
  const { gate, reports, clock } = rig();
  const result = await gate(budgetsOf({ execWallMs: 5000 })).runExec(28_000, () => {
    clock.mono += 4500;
    return Promise.resolve(42);
  });
  assert.equal(result, 42);
  assert.deepEqual(reports, [{ dimension: "execWallMs", level: "soft", limit: 5000, observed: 4500, unit: "ms" }]);
});

void test("a fast run reports nothing", async () => {
  const { gate, reports, clock } = rig();
  const result = await gate(budgetsOf({ execWallMs: 5000 })).runExec(28_000, () => {
    clock.mono += 3000;
    return Promise.resolve("fast");
  });
  assert.equal(result, "fast");
  assert.deepEqual(reports, []);
});

// ---- diskMb --------------------------------------------------------------------------------------------------------

void test("observeDisk reports soft once, hard once, and reports again after dropping below soft; it never throws", () => {
  const { gate, reports } = rig();
  const g = gate(budgetsOf({ diskMb: 100 }));
  g.observeDisk(50 * MIB);
  assert.equal(reports.length, 0);

  g.observeDisk(85 * MIB);
  g.observeDisk(86 * MIB);
  assert.deepEqual(reports, [{ dimension: "diskMb", level: "soft", limit: 100, observed: 85, unit: "MiB" }]);

  g.observeDisk(101 * MIB);
  g.observeDisk(150 * MIB);
  assert.deepEqual(
    reports.map((breach) => breach.level),
    ["soft", "hard"],
  );
  assert.equal(reports[1]?.observed, 101);

  g.observeDisk(10 * MIB); // below soft: re-arms
  g.observeDisk(85 * MIB);
  assert.deepEqual(
    reports.map((breach) => breach.level),
    ["soft", "hard", "soft"],
  );
});

void test("observeDisk without diskMb reports nothing", () => {
  const { gate, reports } = rig();
  gate(budgetsOf({ execWallMs: 5000 })).observeDisk(1e12);
  assert.deepEqual(reports, []);
});

void test("admitSnapshot refuses a snapshot whose projected bytes would take the footprint over diskMb, and reports the projected breach", async () => {
  const { gate, reports } = rig();
  const g = gate(budgetsOf({ diskMb: 100 }), { measureDiskBytes: () => Promise.resolve(60 * MIB) });
  const error = await rejectionOf(g.admitSnapshot(50 * MIB));
  assert.ok(error instanceof BudgetExceededError);
  assert.equal(error.code, "BUDGET_EXCEEDED");
  assert.deepEqual(reports, [{ dimension: "diskMb", level: "hard", limit: 100, observed: 110, unit: "MiB" }]);
});

void test("admitSnapshot admits a footprint exactly at diskMb with nothing to add, as the soft band and observeDisk judge it (over the limit is hard, at it is not)", async () => {
  const { gate, reports } = rig();
  const g = gate(budgetsOf({ diskMb: 100 }), { measureDiskBytes: () => Promise.resolve(100 * MIB) });
  await g.admitSnapshot(0);
  assert.deepEqual(reports, [{ dimension: "diskMb", level: "soft", limit: 100, observed: 100, unit: "MiB" }]);
  assert.ok((await rejectionOf(g.admitSnapshot(1))) instanceof BudgetExceededError, "one byte more is over");
});

void test("admitSnapshot passes when footprint plus projection stays under diskMb", async () => {
  const { gate, reports } = rig();
  await gate(budgetsOf({ diskMb: 100 }), { measureDiskBytes: () => Promise.resolve(20 * MIB) }).admitSnapshot(30 * MIB);
  assert.deepEqual(reports, []);
});

void test("admitSnapshot passes without a diskMb budget or without a way to measure, and does not measure then", async () => {
  const { gate, reports } = rig();
  let measured = 0;
  const measure = (): Promise<number> => {
    measured += 1;
    return Promise.resolve(1e12);
  };
  await gate(budgetsOf({ execWallMs: 5000 }), { measureDiskBytes: measure }).admitSnapshot(1e12);
  await gate(budgetsOf({ diskMb: 100 })).admitSnapshot(1e12);
  assert.equal(measured, 0);
  assert.deepEqual(reports, []);
});

void test("a measure that times out propagates TOOL_TIMEOUT and reports nothing", async () => {
  const { gate, reports } = rig();
  const g = gate(budgetsOf({ diskMb: 100 }), { measureDiskBytes: () => Promise.reject(makeRealmError("TOOL_TIMEOUT")) });
  const error = await rejectionOf(g.admitSnapshot(1));
  assert.ok(error instanceof RealmError);
  assert.equal(error.code, "TOOL_TIMEOUT");
  assert.deepEqual(reports, []);
});

void test("a write that would take the last disk observation past diskMb is refused; one that fits, and any write before an observation, is not", () => {
  const { gate, reports } = rig();
  const g = gate(budgetsOf({ diskMb: 100 }));
  g.checkWrite(500 * MIB); // nothing observed yet: no disk judgement
  g.observeDisk(99 * MIB);
  reports.length = 0;
  assert.throws(
    () => {
      g.checkWrite(2 * MIB);
    },
    (error: unknown) => error instanceof BudgetExceededError && error.breach.dimension === "diskMb" && error.breach.level === "hard",
  );
  assert.equal(reports.length, 1);
  g.checkWrite(1024);
});

// ---- the burn forecast ---------------------------------------------------------------------------------------------

void test("a footprint trending to diskMb inside the horizon is forecast once per rise, before any level is crossed", () => {
  const { gate, reports, forecasts, clock } = rig();
  const g = gate(budgetsOf({ diskMb: 100 }));
  g.observeDisk(10 * MIB);
  assert.equal(forecasts.length, 0, "one observation is no trend");
  clock.mono = 60_000;
  g.observeDisk(40 * MIB); // 30 MiB/min, 60 MiB left: 2 minutes
  assert.equal(forecasts.length, 1);
  const forecast = forecasts[0];
  assert.ok(forecast !== undefined);
  assert.equal(forecast.dimension, "diskMb");
  assert.equal(forecast.limit, 100);
  assert.equal(forecast.observed, 40);
  assert.equal(forecast.unit, "MiB");
  assert.ok(Math.abs(forecast.ratePerMinute - 30) < 1e-6, "30 MiB a minute");
  assert.equal(forecast.exhaustsInSeconds, 120);
  assert.equal(forecast.horizonSeconds, 900);
  assert.deepEqual(reports, [], "no level was crossed");
  clock.mono = 90_000;
  g.observeDisk(55 * MIB);
  assert.equal(forecasts.length, 1, "the same rise is reported once");
});

void test("a footprint that is not growing, or whose limit is further off than the horizon, is not forecast", () => {
  const flat = rig();
  const a = flat.gate(budgetsOf({ diskMb: 100 }));
  a.observeDisk(50 * MIB);
  flat.clock.mono = 120_000;
  a.observeDisk(50 * MIB);
  assert.equal(flat.forecasts.length, 0);

  const slow = rig();
  const b = slow.gate(budgetsOf({ diskMb: 1_000_000 }));
  b.observeDisk(10 * MIB);
  slow.clock.mono = 60_000;
  b.observeDisk(40 * MIB);
  assert.equal(slow.forecasts.length, 0);
});

// ---- tightening a running gate --------------------------------------------------------------------------------------

void test("tighten narrows the budgets in force, refuses a raise, and judges the last disk observation against the new limit", () => {
  const { gate, reports } = rig();
  const g = gate(budgetsOf({ diskMb: 100 }));
  g.observeDisk(60 * MIB);
  assert.deepEqual(reports, []);
  assert.equal(g.tighten({ diskMb: 50 }).diskMb, 50);
  assert.equal(g.budgets.diskMb, 50);
  assert.deepEqual(reports, [{ dimension: "diskMb", level: "hard", limit: 50, observed: 60, unit: "MiB" }]);
  assert.throws(
    () => g.tighten({ diskMb: 80 }),
    (error: unknown) => error instanceof BudgetExceededError && error.breach.limit === 50,
  );
  assert.equal(g.budgets.diskMb, 50, "a refused raise changes nothing");
});

void test("tighten applies a session's execWallMs to the next exec", async () => {
  const { gate } = rig();
  const g = gate(budgetsOf({}));
  g.tighten({ execWallMs: 2000 });
  assert.equal(await g.runExec(28_000, (deadlineMs) => Promise.resolve(deadlineMs)), 2000);
});

// ---- the reporter --------------------------------------------------------------------------------------------------

interface LoggedLine {
  readonly level: "warn" | "error";
  readonly event: string;
}

function recordingLogger(lines: LoggedLine[]): Logger {
  const logger: Logger = {
    debug() {},
    info() {},
    warn(event) {
      lines.push({ level: "warn", event });
    },
    error(event) {
      lines.push({ level: "error", event });
    },
    child() {
      return logger;
    },
    droppedLines() {
      return 0;
    },
  };
  return logger;
}

function recordingEmitter(emitted: EmitInput[]): EventEmitter {
  return {
    emit(input) {
      emitted.push(input);
    },
    emitDraft() {},
    attachBus() {
      return () => {};
    },
  };
}

void test("a hard breach appends one audit line and emits one realm.budget.breach under the same correlation id", () => {
  const audit: AuditEntryInput[] = [];
  const emitted: EmitInput[] = [];
  const reporter = createBudgetReporter({
    sessionId: "s-1",
    audit: (entry) => {
      audit.push(entry);
    },
    events: recordingEmitter(emitted),
  });
  reporter.report({ dimension: "diskMb", level: "hard", limit: 100, observed: 120, unit: "MiB" });

  assert.equal(audit.length, 1);
  assert.equal(audit[0]?.tool, "budget.hard.diskMb");
  assert.equal(audit[0].outcome, "BUDGET_EXCEEDED");
  assert.equal(audit[0].sessionId, "s-1");
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0]?.name, "realm.budget.breach");
  assert.equal(emitted[0].sessionId, "s-1");
  assert.deepEqual(emitted[0].payload, { dimension: "diskMb", level: "hard", limit: 100, observed: 120, unit: "MiB" });
  const correlationId = audit[0].correlationId;
  assert.ok(typeof correlationId === "string" && correlationId.length > 0);
  assert.equal(emitted[0].correlationId, correlationId);
});

void test("a caller's correlation id is used for both the audit line and the event", () => {
  const audit: AuditEntryInput[] = [];
  const emitted: EmitInput[] = [];
  const reporter = createBudgetReporter({
    sessionId: "s-1",
    audit: (entry) => {
      audit.push(entry);
    },
    events: recordingEmitter(emitted),
  });
  reporter.report({ dimension: "execWallMs", level: "hard", limit: 5000, observed: 5100, unit: "ms" }, "corr-77");
  assert.equal(audit[0]?.correlationId, "corr-77");
  assert.equal(emitted[0]?.correlationId, "corr-77");
});

void test("a soft breach is audited with outcome ok under budget.soft.<dimension>", () => {
  const audit: AuditEntryInput[] = [];
  const emitted: EmitInput[] = [];
  const reporter = createBudgetReporter({
    sessionId: "s-2",
    audit: (entry) => {
      audit.push(entry);
    },
    events: recordingEmitter(emitted),
  });
  reporter.report({ dimension: "writeBytesPerMin", level: "soft", limit: 10_000, observed: 8100, unit: "bytes/min" });
  assert.equal(audit[0]?.tool, "budget.soft.writeBytesPerMin");
  assert.equal(audit[0].outcome, "ok");
  assert.equal(emitted[0]?.payload["level"], "soft");
});

void test("an audit function that throws neither stops the event nor throws, and is logged", () => {
  const emitted: EmitInput[] = [];
  const lines: LoggedLine[] = [];
  const reporter = createBudgetReporter({
    sessionId: "s-3",
    audit: () => {
      throw makeRealmError("AUDIT_WRITE_FAILED");
    },
    events: recordingEmitter(emitted),
    logger: recordingLogger(lines),
  });
  reporter.report({ dimension: "diskMb", level: "hard", limit: 1, observed: 2, unit: "MiB" });
  assert.equal(emitted.length, 1);
  assert.ok(lines.some((line) => line.level === "error" && line.event === "budget.audit_failed"));
});

void test("the reporter works with no emitter and no logger", () => {
  const audit: AuditEntryInput[] = [];
  createBudgetReporter({
    sessionId: "s-4",
    audit: (entry) => {
      audit.push(entry);
    },
  }).report({ dimension: "pids", level: "soft", limit: 100, observed: 90, unit: "pids" });
  assert.equal(audit.length, 1);
});

void test("a forecast appends one audit line (outcome ok) and emits one realm.budget.forecast under the same correlation id, and never throws", () => {
  const audit: AuditEntryInput[] = [];
  const emitted: EmitInput[] = [];
  const reporter = createBudgetReporter({
    sessionId: "s-1",
    audit: (entry) => {
      audit.push(entry);
    },
    events: recordingEmitter(emitted),
  });
  const forecast = { dimension: "diskMb", limit: 100, observed: 40, unit: "MiB", ratePerMinute: 30, exhaustsInSeconds: 120, horizonSeconds: 900 } as const;
  reporter.forecast(forecast);
  assert.equal(audit.length, 1);
  assert.equal(audit[0]?.tool, "budget.forecast.diskMb");
  assert.equal(audit[0].outcome, "ok");
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0]?.name, "realm.budget.forecast");
  assert.equal(emitted[0].correlationId, audit[0].correlationId);
  assert.deepEqual(emitted[0].payload, {
    dimension: "diskMb",
    limit: 100,
    observed: 40,
    unit: "MiB",
    ratePerMinute: 30,
    exhaustsInSeconds: 120,
    horizonSeconds: 900,
  });

  const failing = createBudgetReporter({
    sessionId: "s-1",
    audit: () => {
      throw makeRealmError("AUDIT_WRITE_FAILED");
    },
  });
  failing.forecast(forecast);
});
