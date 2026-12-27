// The daemon's disk-budget monitor (E15, FF-H-3): a timer-driven observation of each active session's footprint into its gate.
// A test drives tick() directly, so no timer or clock decides the outcome.

import { test } from "node:test";
import assert from "node:assert/strict";
import { startDiskMonitor } from "../../src/budgets/disk-monitor.js";
import { createBudgetGate, type BudgetGate } from "../../src/budgets/gate.js";
import type { BudgetBreach } from "../../src/core/budgets.js";
import { makeRealmError } from "../../src/core/errors.js";
import type { Logger } from "../../src/observe/logger.js";

const MIB = 1024 * 1024;

// The session shape the monitor observes.
type MonitoredDisk = ReturnType<Parameters<typeof startDiskMonitor>[0]["sessions"]>[number];

function gateWith(diskMb: number | undefined, reports: BudgetBreach[]): BudgetGate {
  return createBudgetGate({
    budgets: { softRatio: 0.8, ...(diskMb === undefined ? {} : { diskMb }) },
    reporter: {
      report: (breach) => {
        reports.push(breach);
      },
      forecast: () => undefined,
    },
  });
}

function recordingLogger(warns: string[]): Logger {
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: (event) => {
      warns.push(event);
    },
    error: () => undefined,
    child: () => logger,
    droppedLines: () => 0,
  };
  return logger;
}

void test("a tick folds each session's footprint into its gate, with no status poll, and reports a crossed level", async () => {
  const reports: BudgetBreach[] = [];
  const session: MonitoredDisk = { sessionId: "s1", gate: gateWith(100, reports), measureBytes: () => Promise.resolve(90 * MIB) };
  const monitor = startDiskMonitor({ intervalMs: 3_600_000, sessions: () => [session], logger: recordingLogger([]) });
  try {
    await monitor.tick();
    assert.deepEqual(reports, [{ dimension: "diskMb", level: "soft", limit: 100, observed: 90, unit: "MiB" }]);
    // The observation is the gate's last one: a write past the limit is now refused.
    assert.throws(() => {
      session.gate.checkWrite(11 * MIB);
    });
  } finally {
    monitor.stop();
  }
});

void test("a session with no diskMb budget is not measured", async () => {
  let measured = 0;
  const session: MonitoredDisk = {
    sessionId: "s1",
    gate: gateWith(undefined, []),
    measureBytes: () => {
      measured += 1;
      return Promise.resolve(1);
    },
  };
  const monitor = startDiskMonitor({ intervalMs: 3_600_000, sessions: () => [session], logger: recordingLogger([]) });
  try {
    await monitor.tick();
    assert.equal(measured, 0);
  } finally {
    monitor.stop();
  }
});

void test("a measurement that fails is a log line, the tick does not throw, and the next tick measures again", async () => {
  const warns: string[] = [];
  let fail = true;
  const reports: BudgetBreach[] = [];
  const session: MonitoredDisk = {
    sessionId: "s1",
    gate: gateWith(100, reports),
    measureBytes: () => (fail ? Promise.reject(makeRealmError("TOOL_TIMEOUT")) : Promise.resolve(95 * MIB)),
  };
  const monitor = startDiskMonitor({ intervalMs: 3_600_000, sessions: () => [session], logger: recordingLogger(warns) });
  try {
    await monitor.tick();
    assert.deepEqual(warns, ["budget.disk_observe_failed"]);
    assert.equal(reports.length, 0);
    fail = false;
    await monitor.tick();
    assert.equal(reports.length, 1);
  } finally {
    monitor.stop();
  }
});

void test("a session whose measurement is still running is skipped, so walks never stack", async () => {
  let started = 0;
  let release: (bytes: number) => void = () => undefined;
  const session: MonitoredDisk = {
    sessionId: "s1",
    gate: gateWith(100, []),
    measureBytes: () => {
      started += 1;
      return new Promise<number>((resolve) => {
        release = resolve;
      });
    },
  };
  const monitor = startDiskMonitor({ intervalMs: 3_600_000, sessions: () => [session], logger: recordingLogger([]) });
  try {
    const first = monitor.tick();
    await monitor.tick();
    assert.equal(started, 1, "the second tick found the first walk in flight");
    release(1);
    await first;
    const third = monitor.tick();
    assert.equal(started, 2, "the walk is free again once it settled");
    release(1);
    await third;
  } finally {
    monitor.stop();
  }
});

void test("a stopping daemon is not measured", async () => {
  let measured = 0;
  const session: MonitoredDisk = {
    sessionId: "s1",
    gate: gateWith(100, []),
    measureBytes: () => {
      measured += 1;
      return Promise.resolve(1);
    },
  };
  const monitor = startDiskMonitor({ intervalMs: 3_600_000, sessions: () => [session], logger: recordingLogger([]), isStopping: () => true });
  try {
    await monitor.tick();
    assert.equal(measured, 0);
  } finally {
    monitor.stop();
  }
});

void test("a walk that finishes after the deadline still reaches the gate", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finish: (bytes: number) => void = () => undefined;
  const reports: BudgetBreach[] = [];
  const warns: string[] = [];
  const session: MonitoredDisk = {
    sessionId: "s1",
    gate: gateWith(100, reports),
    measureBytes: () =>
      new Promise<number>((resolve) => {
        finish = resolve;
      }),
  };
  const monitor = startDiskMonitor({ intervalMs: 3_600_000, sessions: () => [session], logger: recordingLogger(warns) });
  try {
    const first = monitor.tick();
    t.mock.timers.tick(60_000);
    await first;
    assert.deepEqual(warns, ["budget.disk_observe_failed"]);
    finish(101 * MIB);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(reports, [{ dimension: "diskMb", level: "hard", limit: 100, observed: 101, unit: "MiB" }]);
    assert.throws(() => {
      session.gate.checkWrite(1);
    });
  } finally {
    monitor.stop();
  }
});

void test("a walk the tick gave up on is not started again while it runs", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let walks = 0;
  let finish: (bytes: number) => void = () => undefined;
  const session: MonitoredDisk = {
    sessionId: "s1",
    gate: gateWith(100, []),
    measureBytes: () => {
      walks += 1;
      return new Promise<number>((resolve) => {
        finish = resolve;
      });
    },
  };
  const monitor = startDiskMonitor({ intervalMs: 3_600_000, sessions: () => [session], logger: recordingLogger([]) });
  try {
    const first = monitor.tick();
    t.mock.timers.tick(60_000);
    await first;
    await monitor.tick();
    assert.equal(walks, 1);
    finish(1);
    await new Promise((resolve) => setImmediate(resolve));
    void monitor.tick();
    assert.equal(walks, 2);
    finish(1);
  } finally {
    monitor.stop();
  }
});
