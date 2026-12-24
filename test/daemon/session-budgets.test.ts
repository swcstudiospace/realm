// The session-budgets control method (E15, FF-H-4): a loop reads or tightens its own session's budgets from the control surface.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBudgetGate } from "../../src/budgets/gate.js";
import { parseControlSelection } from "../../src/daemon/channel.js";
import { runSessionBudgets } from "../../src/daemon/session-budgets.js";

const SESSION = "p0123456789ab";
const SELECTION = { workspaceRoot: "/work/project", sessionId: SESSION };

function handleWith(diskMb: number | undefined) {
  return {
    budgets: createBudgetGate({
      budgets: { softRatio: 0.8, ...(diskMb === undefined ? {} : { diskMb }) },
      reporter: { report: () => undefined, forecast: () => undefined },
    }),
  };
}

function withStateDir(run: (stateDir: string) => void): void {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-session-budgets-")));
  try {
    run(stateDir);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
}

void test("the channel accepts a selection alone or with a budgets member, and refuses any other member", () => {
  assert.deepEqual(parseControlSelection("session-budgets", { selection: SELECTION }), { selection: SELECTION });
  assert.deepEqual(parseControlSelection("session-budgets", { selection: SELECTION, budgets: { diskMb: 5 } }), { selection: SELECTION });
  assert.throws(() => parseControlSelection("session-budgets", { selection: SELECTION, token: "x" }));
  assert.throws(() => parseControlSelection("session-budgets", { budgets: { diskMb: 5 } }));
  assert.throws(() => parseControlSelection("session-budgets", undefined));
});

void test("a read answers the budgets in force and writes nothing", () => {
  withStateDir((stateDir) => {
    const reply = runSessionBudgets(1, { stateDir }, SESSION, handleWith(100), { selection: SELECTION });
    assert.deepEqual(reply, { id: 1, result: { budgets: { diskMb: 100, softRatio: 0.8 } } });
    assert.equal(existsSync(join(stateDir, "audit")), false);
  });
});

void test("a tightening takes effect on the gate, is audited, and a later raise is refused BUDGET_EXCEEDED", () => {
  withStateDir((stateDir) => {
    const handle = handleWith(100);
    const reply = runSessionBudgets(2, { stateDir }, SESSION, handle, { selection: SELECTION, budgets: { diskMb: 40, execWallMs: 5000 } });
    assert.deepEqual(reply, { id: 2, result: { budgets: { diskMb: 40, execWallMs: 5000, softRatio: 0.8 } } });
    assert.equal(handle.budgets.budgets.diskMb, 40);
    const audit = readFileSync(join(stateDir, "audit", `${SESSION}.jsonl`), "utf8");
    assert.ok(audit.includes("session-budgets.tighten"));

    const raised = runSessionBudgets(3, { stateDir }, SESSION, handle, { selection: SELECTION, budgets: { diskMb: 60 } });
    assert.equal(raised.error?.code, "BUDGET_EXCEEDED");
    assert.equal(handle.budgets.budgets.diskMb, 40, "the refused raise changed nothing");
  });
});

void test("a session with no policy budgets can set its own, and a value out of range, a container limit and an unknown key are SCHEMA_INVALID", () => {
  withStateDir((stateDir) => {
    const handle = handleWith(undefined);
    const set = runSessionBudgets(1, { stateDir }, SESSION, handle, { selection: SELECTION, budgets: { writeBytesPerMin: 4096 } });
    assert.equal(set.error, undefined);
    assert.equal(handle.budgets.budgets.writeBytesPerMin, 4096);
    for (const budgets of [{ diskMb: 0 }, { diskMb: 1.5 }, { diskMb: "5" }, { cpu: 1 }, { memoryMb: 256 }, { pids: 64 }, { nope: 1 }, [], "x"]) {
      const reply = runSessionBudgets(1, { stateDir }, SESSION, handle, { selection: SELECTION, budgets });
      assert.equal(reply.error?.code, "SCHEMA_INVALID", JSON.stringify(budgets));
    }
  });
});

void test("a project with no admitted session is REALM_NOT_ACTIVE", () => {
  withStateDir((stateDir) => {
    assert.equal(runSessionBudgets(1, { stateDir }, SESSION, undefined, { selection: SELECTION }).error?.code, "REALM_NOT_ACTIVE");
  });
});
