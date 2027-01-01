// The graph event log (SPE-40639): per-worktree seq, the derived root state, fail-closed
// appends and tolerant reads. The continuum mirror stays off: nothing hands it an environment.

import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appendEvent, readLoopContext, type GraphState } from "../../src/session/graph-events.js";
import { testTimeout } from "../support/timing.js";

function withStateDir(run: (stateDir: string) => void): void {
  const stateDir = mkdtempSync(join(tmpdir(), "realm-graph-events-"));
  try {
    run(stateDir);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
}

const logOf = (stateDir: string, graphId: string): string => join(stateDir, "graph-events", `${graphId}.jsonl`);

void test("seq counts per worktree and the context follows the latest state", testTimeout(30_000), () => {
  withStateDir((stateDir) => {
    assert.equal(readLoopContext(stateDir, "g1").root, "idle");
    assert.equal(appendEvent(stateDir, "g1", { worktreeId: "a", from: "queued", to: "running" }).seq, 1);
    assert.equal(appendEvent(stateDir, "g1", { worktreeId: "b", from: "queued", to: "running" }).seq, 1);
    const second = appendEvent(stateDir, "g1", { worktreeId: "a", from: "running", to: "completed", cause: "done" });
    assert.equal(second.seq, 2);
    const context = readLoopContext(stateDir, "g1");
    assert.deepEqual(context.worktrees, { a: "completed", b: "running" });
    assert.equal(context.lastSeq, 2);
    assert.equal(context.root, "progressing");
  });
});

void test("the root state is derived from the latest state of every worktree", testTimeout(30_000), () => {
  const cases: ReadonlyArray<readonly [GraphState, GraphState, string]> = [
    ["running", "completed", "reconciled"],
    ["running", "conflicted", "conflicted"],
    ["running", "paused", "degraded"],
    ["running", "failed", "progressing"],
  ];
  withStateDir((stateDir) => {
    for (const [index, [from, to, root]] of cases.entries()) {
      appendEvent(stateDir, `root-${String(index)}`, { worktreeId: "a", from, to });
      assert.equal(readLoopContext(stateDir, `root-${String(index)}`).root, root);
    }
  });
});

void test("a rejected append writes nothing", testTimeout(30_000), () => {
  withStateDir((stateDir) => {
    const refused = { code: "SCHEMA_INVALID" };
    assert.throws(() => appendEvent(stateDir, "g2", { worktreeId: "a", from: "completed", to: "running" }), refused);
    assert.throws(() => appendEvent(stateDir, "g2", { worktreeId: "../a", from: "queued", to: "running" }), refused);
    assert.throws(() => appendEvent(stateDir, "../g2", { worktreeId: "a", from: "queued", to: "running" }), refused);
    assert.throws(
      () => appendEvent(stateDir, "g2", { worktreeId: "a", from: "queued", to: "running", cause: "" }),
      refused,
    );
    assert.throws(() => readLoopContext(stateDir, "../g2"), refused);
    assert.equal(existsSync(join(stateDir, "graph-events")), false);
  });
});

void test("bad and torn lines are skipped and the next append starts its own line", testTimeout(30_000), () => {
  withStateDir((stateDir) => {
    appendEvent(stateDir, "g3", { worktreeId: "a", from: "queued", to: "running" });
    appendFileSync(logOf(stateDir, "g3"), 'not json\n{"seq":9,"worktreeId":"a","from":"completed","to":"running"}\n{"seq":');
    assert.equal(readLoopContext(stateDir, "g3").lastSeq, 1);
    assert.equal(appendEvent(stateDir, "g3", { worktreeId: "a", from: "running", to: "waiting" }).seq, 2);
    assert.equal(readLoopContext(stateDir, "g3").worktrees["a"], "waiting");
    assert.match(readFileSync(logOf(stateDir, "g3"), "utf8"), /\{"seq":\n\{"seq":2,/);
  });
});

void test("a log path that is not a regular file is refused", testTimeout(30_000), () => {
  withStateDir((stateDir) => {
    mkdirSync(join(stateDir, "graph-events"), { recursive: true });
    symlinkSync(join(stateDir, "elsewhere"), logOf(stateDir, "g4"));
    assert.throws(() => readLoopContext(stateDir, "g4"), { code: "SCHEMA_INVALID" });
    assert.equal(existsSync(join(stateDir, "elsewhere")), false);
  });
});
