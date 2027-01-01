// Realm write-path pins for delta threads (FAB-06, FAB-08): concurrent writes of one file by
// two threads reconcile into one merged file with one continuum notice, every write audit line
// carries the thread id, and a write from a thread whose claim was taken over is LOCK_CONFLICT.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AuditEntryInput } from "../../src/audit/log.js";
import { openContinuum } from "../../src/continuum/ledger.js";
import type { ThreadWriteContext } from "../../src/continuum/thread-write.js";
import type { Policy } from "../../src/contract/validate.js";
import { RealmError } from "../../src/core/errors.js";
import { LockTable } from "../../src/fs/locks.js";
import { bindRoot, type PinnedRoot } from "../../src/fs/root.js";
import { gateMutation } from "../../src/lifecycle/mutation-gate.js";
import { claimLockPathOf, tryAcquireWorktreeClaim } from "../../src/session/worktree-claim.js";
import { writeWorkspaceFile, type WorkspaceDeps } from "../../src/tools/workspace.js";

const SESSION = "sess-workspace-thread";
const ADVISORY: Policy = {
  mode: "advisory",
  workspaceRoots: [],
  credentialAllow: [],
  egressAllow: [],
  shellEnabled: false,
  startupBudgetMs: 1000,
  toolQueueMs: 2000,
};

interface Fixture {
  readonly base: string;
  readonly ws: string;
  readonly stateDir: string;
  readonly root: PinnedRoot;
  readonly locks: LockTable;
  readonly audit: Array<AuditEntryInput & { readonly threadId?: string }>;
}

function makeFixture(t: TestContext): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-thread-write-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const ws = join(base, "ws");
  const stateDir = join(base, "state");
  mkdirSync(ws);
  mkdirSync(stateDir);
  writeFileSync(join(ws, "doc.txt"), "intro\n");
  return { base, ws, stateDir, root: bindRoot(ws), locks: new LockTable(), audit: [] };
}

function depsFor(f: Fixture, thread: ThreadWriteContext, sessionId = SESSION): WorkspaceDeps {
  return {
    sessionId,
    boundRoot: f.root,
    locks: f.locks,
    credentialAllow: [],
    audit: (entry) => {
      f.audit.push(entry);
    },
    mutationGate: () => gateMutation(ADVISORY, "active"),
    thread,
  };
}

function threadOf(f: Fixture, threadId: string, shared = true): ThreadWriteContext {
  return { stateDir: f.stateDir, threadId, graphId: "project-1", shared };
}

function shaOfText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

void test("two threads editing one file reconcile both codeblocks into the file and one ledger notice (FAB-08)", (t) => {
  const f = makeFixture(t);
  const base = readFileSync(join(f.ws, "doc.txt"), "utf8");
  const baseSha = shaOfText(base);
  const blockA = "```\nA\n```\n";
  const blockB = "```\nB\n```\n";

  const first = writeWorkspaceFile(depsFor(f, threadOf(f, "thread1"), "sess-thread-1"), {
    path: "doc.txt",
    content: `${base}${blockA}`,
    ifMatchSha256: baseSha,
  });
  const second = writeWorkspaceFile(depsFor(f, threadOf(f, "thread2"), "sess-thread-2"), {
    path: "doc.txt",
    content: `${base}${blockB}`,
    ifMatchSha256: baseSha,
  });

  const merged = readFileSync(join(f.ws, "doc.txt"), "utf8");
  assert.ok(merged.includes(blockA), `merged file must hold codeblock A: ${JSON.stringify(merged)}`);
  assert.ok(merged.includes(blockB), `merged file must hold codeblock B: ${JSON.stringify(merged)}`);
  assert.equal(second.sha256, shaOfText(merged));
  assert.equal(second.bytes, Buffer.byteLength(merged, "utf8"));
  assert.ok(first.sha256.length === 64);

  const notices = openContinuum({ stateDir: f.stateDir }).notices("project-1", "doc.txt");
  assert.equal(notices.length, 1, "exactly one continuum notice per reconciliation");
  const notice = notices[0];
  assert.ok(notice !== undefined && notice.notice === "reconcile");
  assert.deepEqual([...notice.threads].sort(), ["thread1", "thread2"]);
  assert.equal(notice.applied.length, 2);
  assert.deepEqual(
    notice.applied.map((edit) => edit.threadId).sort(),
    ["thread1", "thread2"],
  );

  const auditForThreads = f.audit.filter((entry) => entry.tool === "write" && entry.path === "doc.txt");
  assert.ok(auditForThreads.length >= 4);
  assert.equal(auditForThreads.every((entry) => entry.threadId === "thread1" || entry.threadId === "thread2"), true);
  const secondResult = f.audit
    .filter((entry) => entry.tool === "write" && entry.path === "doc.txt" && entry.phase === "result" && entry.outcome === "ok")
    .at(-1);
  assert.ok(secondResult !== undefined, "expected a second-result audit line");
  assert.equal(secondResult.threadId, "thread2");
  assert.equal(secondResult.sha256, second.sha256);
});

void test("a write from a thread whose claim was taken over is refused LOCK_CONFLICT and changes nothing (FAB-06)", (t) => {
  const f = makeFixture(t);
  const threadId = "thread-claim";
  const acquired = tryAcquireWorktreeClaim(f.stateDir, threadId);
  if (acquired.status !== "acquired") {
    assert.fail("the worktree claim must be acquired");
  }
  const handle = acquired.handle;
  t.after(() => {
    handle.release();
  });

  const ok = writeWorkspaceFile(depsFor(f, threadOf(f, threadId)), { path: "doc.txt", content: "before takeover" });
  assert.equal(readFileSync(join(f.ws, "doc.txt"), "utf8"), "before takeover");
  assert.equal(ok.bytes, "before takeover".length);

  const lockPath = claimLockPathOf(f.stateDir, threadId);
  writeFileSync(
    lockPath,
    `${JSON.stringify({ schema: 1, pid: process.pid + 99_999, startTicks: "1", bootId: "other-boot", worktreeId: threadId })}\n`,
    { mode: 0o600 },
  );

  assert.throws(
    () => writeWorkspaceFile(depsFor(f, threadOf(f, threadId)), { path: "doc.txt", content: "after takeover" }),
    (error: unknown) => error instanceof RealmError && error.code === "LOCK_CONFLICT",
  );
  assert.equal(readFileSync(join(f.ws, "doc.txt"), "utf8"), "before takeover");
  const last = f.audit.filter((entry) => entry.tool === "write").at(-1);
  assert.ok(last !== undefined, "expected a write audit line");
  assert.equal(last.phase, "result");
  assert.equal(last.outcome, "LOCK_CONFLICT");
  assert.equal(last.threadId, threadId);
});
