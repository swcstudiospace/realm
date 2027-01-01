// Delta-thread registry pins (FAB-04, FAB-05): a thread is a registered worktree bound to a
// graph, session, root and state; state changes append to the continuum ledger; shared mode
// admits only active worktree threads; realm thread list|status print the registry fields.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runThreadCommand } from "../../src/cli/thread.js";
import { openContinuum } from "../../src/continuum/ledger.js";
import { RealmError } from "../../src/core/errors.js";
import { sessionIdOfWorkspace } from "../../src/session/paths.js";
import {
  listThreadEntries,
  readThreadEntry,
  registerThread,
  setThreadState,
  sharedThreadOf,
  threadForSession,
} from "../../src/session/thread-registry.js";

interface Fixture {
  readonly stateDir: string;
  readonly w1: string;
  readonly w2: string;
}

function fixture(t: TestContext): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-thread-registry-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const stateDir = join(base, "state");
  const w1 = join(base, "wt1");
  const w2 = join(base, "wt2");
  mkdirSync(stateDir);
  mkdirSync(w1);
  mkdirSync(w2);
  return { stateDir, w1, w2 };
}

void test("a registered worktree is an active thread and its state changes land on the continuum ledger (FAB-05)", (t) => {
  const f = fixture(t);
  const root1 = realpathSync(f.w1);
  const thread = registerThread(f.stateDir, f.w1, "project-1", "runtime-1");
  const expectedId = sessionIdOfWorkspace(root1);
  assert.deepEqual(thread, {
    threadId: expectedId,
    graphId: "project-1",
    sessionId: expectedId,
    worktreeRoot: root1,
    state: "active",
  });
  assert.deepEqual(readThreadEntry(f.stateDir, expectedId), thread);
  assert.equal(threadForSession(f.stateDir, expectedId)?.threadId, expectedId);
  assert.equal(threadForSession(f.stateDir, "unknown-session"), null);
  assert.equal(readThreadEntry(f.stateDir, "unknown-thread"), null);

  const continuum = openContinuum({ stateDir: f.stateDir });
  let notices = continuum.notices("project-1");
  assert.equal(notices.length, 1);
  const activeNotice = notices[0];
  assert.ok(activeNotice !== undefined && activeNotice.notice === "thread-state");
  assert.equal(activeNotice.threadId, expectedId);
  assert.equal(activeNotice.sessionId, expectedId);
  assert.equal(activeNotice.worktreeRoot, root1);
  assert.equal(activeNotice.state, "active");

  // Repeating the registration is idempotent and appends nothing.
  assert.deepEqual(registerThread(f.stateDir, f.w1, "project-1", "runtime-1"), thread);
  assert.equal(continuum.notices("project-1").length, 1);

  const released = setThreadState(f.stateDir, expectedId, "released");
  assert.equal(released.state, "released");
  notices = continuum.notices("project-1");
  assert.equal(notices.length, 2);
  const releasedNotice = notices[1];
  assert.ok(releasedNotice !== undefined && releasedNotice.notice === "thread-state");
  assert.equal(releasedNotice.state, "released");
  assert.equal(setThreadState(f.stateDir, expectedId, "released").state, "released");
  assert.equal(continuum.notices("project-1").length, 2);
  assert.throws(
    () => setThreadState(f.stateDir, "unknown-thread", "released"),
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
});

void test("shared mode admits only active worktree threads; exclusive keeps the existing posture (FAB-04)", (t) => {
  const f = fixture(t);
  const first = registerThread(f.stateDir, f.w1, "project-1", "runtime-1");
  const second = registerThread(f.stateDir, f.w2, "project-1", "runtime-1");
  assert.notEqual(first.threadId, second.threadId);

  assert.equal(sharedThreadOf(f.stateDir, "exclusive", first.sessionId, first.worktreeRoot), undefined);
  assert.equal(sharedThreadOf(f.stateDir, "shared", first.sessionId, first.worktreeRoot)?.threadId, first.threadId);
  assert.equal(sharedThreadOf(f.stateDir, "shared", "unknown-session", first.worktreeRoot)?.threadId, first.threadId);

  setThreadState(f.stateDir, first.threadId, "released");
  assert.equal(sharedThreadOf(f.stateDir, "shared", first.sessionId, first.worktreeRoot), undefined);
  assert.deepEqual(
    listThreadEntries(f.stateDir).map((entry) => [entry.threadId, entry.state]).sort(),
    [
      [first.threadId, "released"],
      [second.threadId, "active"],
    ].sort(),
  );
});

void test("realm thread list and status print threadId, graphId, sessionId, worktreeRoot and state (FAB-05)", (t) => {
  const f = fixture(t);
  const thread = registerThread(f.stateDir, f.w1, "project-1", "runtime-1");
  const deps = { stateDir: () => ({ stateDir: f.stateDir }) };

  const listed = runThreadCommand(["list"], deps);
  assert.equal(listed.exitCode, 0);
  const rows = JSON.parse(listed.stdout) as Array<Record<string, unknown>>;
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {
    threadId: thread.threadId,
    graphId: "project-1",
    sessionId: thread.sessionId,
    worktreeRoot: thread.worktreeRoot,
    state: "active",
  });

  for (const argv of [["status", thread.threadId], ["status", "--thread", thread.threadId]]) {
    const status = runThreadCommand(argv, deps);
    assert.equal(status.exitCode, 0);
    assert.deepEqual(JSON.parse(status.stdout), {
      threadId: thread.threadId,
      graphId: "project-1",
      sessionId: thread.sessionId,
      worktreeRoot: thread.worktreeRoot,
      state: "active",
    });
  }

  const missing = runThreadCommand(["status", "unknown-thread"], deps);
  assert.equal(missing.exitCode, 1);
  assert.equal(missing.stdout, "SCHEMA_INVALID\n");

  const usage = runThreadCommand(["bogus"], deps);
  assert.equal(usage.exitCode, 2);
  const unresolved = runThreadCommand(["list"], { stateDir: () => ({ code: "SCHEMA_INVALID" as const }) });
  assert.equal(unresolved.exitCode, 2);
});
