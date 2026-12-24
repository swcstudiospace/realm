// The daemon's wiring of the disk-budget monitor (E15, FF-H-3): the registry's active sessions are measured over their real workspace
// and checkpoint footprint and folded into their gates by the monitor's own tick, with no status poll involved.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBudgetGate } from "../../src/budgets/gate.js";
import type { BudgetBreach } from "../../src/core/budgets.js";
import { startDaemonBudgetMonitor } from "../../src/daemon/budget-wiring.js";
import { SessionRegistry, type SessionEntry } from "../../src/daemon/sessions.js";
import { nullLogger } from "../../src/observe/logger.js";

const MIB = 1024 * 1024;

function world(t: TestContext, state: string) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-budget-wiring-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const ws = join(base, "ws");
  mkdirSync(ws);
  writeFileSync(join(ws, "blob.bin"), Buffer.alloc(3 * MIB, 1));
  const reports: BudgetBreach[] = [];
  const gate = createBudgetGate({
    budgets: { diskMb: 2, softRatio: 0.8 },
    reporter: {
      report: (breach) => {
        reports.push(breach);
      },
      forecast: () => undefined,
    },
  });
  const entry = {
    sessionId: "p0123456789ab",
    pinned: { realPath: ws },
    handle: { budgets: gate, controller: { snapshot: () => ({ state }) } },
  } as unknown as SessionEntry;
  const registry = new SessionRegistry();
  registry.set(entry.sessionId, entry);
  return { base, registry, reports };
}

void test("without the budgetMonitor option no monitor starts", (t) => {
  const w = world(t, "active");
  assert.equal(startDaemonBudgetMonitor({ options: {}, stateDir: join(w.base, "state"), registry: w.registry, logger: nullLogger, isStopping: () => false }), undefined);
});

void test("a tick measures an active session's workspace and reports the hard breach the status path never saw", async (t) => {
  const w = world(t, "active");
  const monitor = startDaemonBudgetMonitor({
    options: { budgetMonitor: { intervalMs: 3_600_000 } },
    stateDir: join(w.base, "state"),
    registry: w.registry,
    logger: nullLogger,
    isStopping: () => false,
  });
  assert.ok(monitor !== undefined);
  try {
    await monitor.tick();
    assert.equal(w.reports.length, 1);
    assert.equal(w.reports[0]?.dimension, "diskMb");
    assert.equal(w.reports[0].level, "hard");
    assert.equal(w.reports[0].limit, 2);
    assert.ok(w.reports[0].observed >= 3);
  } finally {
    monitor.stop();
  }
});

void test("an unbound session is not measured", async (t) => {
  const w = world(t, "unbound");
  const monitor = startDaemonBudgetMonitor({
    options: { budgetMonitor: { intervalMs: 3_600_000 } },
    stateDir: join(w.base, "state"),
    registry: w.registry,
    logger: nullLogger,
    isStopping: () => false,
  });
  assert.ok(monitor !== undefined);
  try {
    await monitor.tick();
    assert.equal(w.reports.length, 0);
  } finally {
    monitor.stop();
  }
});
