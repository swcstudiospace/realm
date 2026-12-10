// The worktree claim lock (SPE-40639). Hermetic pins over the observable behaviour:
// one winner between two acquirers, takeover after the owner dies, release idempotence,
// malformed locks refused LOCK_CONFLICT, and the bounded wait's LOCK_CONFLICT on expiry.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";

import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RealmError } from "../../src/core/errors.js";
import { currentBootId } from "../../src/session/proc-identity.js";
import {
  acquireWorktreeClaim,
  claimLockPathOf,
  claimsDirOf,
  releaseWorktreeClaim,
  tryAcquireWorktreeClaim,
} from "../../src/session/worktree-claim.js";
import { testTimeout } from "../support/timing.js";

const WORKTREE_ID = "wt-0123456789ab";

function makeState(t: { after: (fn: () => void) => void }): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-claim-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  return base;
}

// A pid that names no live process: a child that has already exited and been reaped.
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
  assert.equal(typeof child.pid, "number", "the child process must have a pid");
  return child.pid;
}

void test(
  "two acquirers yield exactly one winner; the loser sees held with no wait budget",
  testTimeout(30_000),
  async (t) => {
    const stateDir = makeState(t);
    const first = tryAcquireWorktreeClaim(stateDir, WORKTREE_ID);
    const firstStatus: "acquired" | "held" = first.status;
    assert.equal(firstStatus, "acquired");
    const second = tryAcquireWorktreeClaim(stateDir, WORKTREE_ID);
    assert.equal(second.status, "held");
    await assert.rejects(
      acquireWorktreeClaim(stateDir, WORKTREE_ID),
      (error: unknown) => error instanceof RealmError && error.code === "LOCK_CONFLICT",
    );
    if (first.status === "acquired") {
      first.handle.release();
    }
    const third = tryAcquireWorktreeClaim(stateDir, WORKTREE_ID);
    const thirdStatus: "acquired" | "held" = third.status;
    assert.equal(thirdStatus, "acquired");
    if (third.status === "acquired") {
      third.handle.release();
    }
  },
);

void test(
  "a lock held by a dead owner is taken over",
  testTimeout(30_000),
  (t) => {
    const stateDir = makeState(t);
    const bootId = currentBootId();
    assert.notEqual(bootId, null, "the test host must expose a boot id");
    const claimsDir = claimsDirOf(stateDir);
    mkdirSync(claimsDir, { mode: 0o700, recursive: true });
    const lockPath = claimLockPathOf(stateDir, WORKTREE_ID);
    writeFileSync(
      lockPath,
      `${JSON.stringify({ schema: 1, pid: deadPid(), startTicks: "0", bootId, worktreeId: WORKTREE_ID })}\n`,
      { mode: 0o600 },
    );
    const attempt = tryAcquireWorktreeClaim(stateDir, WORKTREE_ID);
    const attemptStatus: "acquired" | "held" = attempt.status;
    assert.equal(attemptStatus, "acquired");
    if (attempt.status === "acquired") {
      attempt.handle.release();
    }
  },
);

void test(
  "a live holder is never taken over",
  testTimeout(30_000),
  (t) => {
    const stateDir = makeState(t);
    const first = tryAcquireWorktreeClaim(stateDir, WORKTREE_ID);
    const firstStatus: "acquired" | "held" = first.status;
    assert.equal(firstStatus, "acquired");
    const second = tryAcquireWorktreeClaim(stateDir, WORKTREE_ID);
    assert.equal(second.status, "held");
    // The winner still owns the lock it published.
    const lockPath = claimLockPathOf(stateDir, WORKTREE_ID);
    const text = readFileSync(lockPath, "utf8");
    assert.match(text, new RegExp(`"pid":${String(process.pid)}`));
    if (first.status === "acquired") {
      first.handle.release();
    }
  },
);

void test(
  "claim release is idempotent and never throws",
  testTimeout(30_000),
  (t) => {
    const stateDir = makeState(t);
    const first = tryAcquireWorktreeClaim(stateDir, WORKTREE_ID);
    const firstStatus: "acquired" | "held" = first.status;
    assert.equal(firstStatus, "acquired");
    if (first.status === "acquired") {
      first.handle.release();
      first.handle.release();
    }
    // Releasing an absent lock is a no-op, and the worktree can be claimed again.
    const lockPath = claimLockPathOf(stateDir, WORKTREE_ID);
    releaseWorktreeClaim(lockPath);
    assert.throws(() => lstatSync(lockPath), /ENOENT/);
    assert.equal(tryAcquireWorktreeClaim(stateDir, WORKTREE_ID).status, "acquired");
    releaseWorktreeClaim(lockPath);
  },
);

void test(
  "a malformed lock file is refused LOCK_CONFLICT and never taken over",
  testTimeout(30_000),
  (t) => {
    const stateDir = makeState(t);
    const claimsDir = claimsDirOf(stateDir);
    mkdirSync(claimsDir, { mode: 0o700, recursive: true });
    const lockPath = claimLockPathOf(stateDir, WORKTREE_ID);
    writeFileSync(lockPath, "not-json{{{", { mode: 0o600 });
    assert.throws(
      () => tryAcquireWorktreeClaim(stateDir, WORKTREE_ID),
      (error: unknown) => error instanceof RealmError && error.code === "LOCK_CONFLICT",
    );
    // Still there: the malformed file was neither followed nor removed.
    assert.equal(lstatSync(lockPath).isFile(), true);
  },
);

void test(
  "a symlink at the lock path is refused LOCK_CONFLICT and neither the link nor its target is removed",
  testTimeout(30_000),
  (t) => {
    const stateDir = makeState(t);
    const claimsDir = claimsDirOf(stateDir);
    mkdirSync(claimsDir, { mode: 0o700, recursive: true });
    const target = join(stateDir, "target.txt");
    writeFileSync(target, "target", { mode: 0o600 });
    const lockPath = claimLockPathOf(stateDir, WORKTREE_ID);
    symlinkSync(target, lockPath);
    assert.throws(
      () => tryAcquireWorktreeClaim(stateDir, WORKTREE_ID),
      (error: unknown) => error instanceof RealmError && error.code === "LOCK_CONFLICT",
    );
    assert.equal(lstatSync(lockPath).isSymbolicLink(), true);
    assert.equal(readFileSync(target, "utf8"), "target");
  },
);

void test(
  "a waiter with a wait budget is granted once the holder releases",
  testTimeout(30_000),
  async (t) => {
    const stateDir = makeState(t);
    const first = tryAcquireWorktreeClaim(stateDir, WORKTREE_ID);
    const firstStatus: "acquired" | "held" = first.status;
    assert.equal(firstStatus, "acquired");
    const waiter = acquireWorktreeClaim(stateDir, WORKTREE_ID, { waitMs: 5_000 });
    if (first.status === "acquired") {
      first.handle.release();
    }
    const handle = await waiter;
    handle.release();
  },
);

void test(
  "an expired wait is LOCK_CONFLICT",
  testTimeout(30_000),
  async (t) => {
    const stateDir = makeState(t);
    const first = tryAcquireWorktreeClaim(stateDir, WORKTREE_ID);
    const firstStatus: "acquired" | "held" = first.status;
    assert.equal(firstStatus, "acquired");
    await assert.rejects(
      acquireWorktreeClaim(stateDir, WORKTREE_ID, { waitMs: 120 }),
      (error: unknown) => error instanceof RealmError && error.code === "LOCK_CONFLICT",
    );
    if (first.status === "acquired") {
      first.handle.release();
    }
  },
);

void test(
  "an unsafe worktree id is SCHEMA_INVALID",
  testTimeout(30_000),
  (t) => {
    const stateDir = makeState(t);
    assert.throws(
      () => tryAcquireWorktreeClaim(stateDir, "../escape"),
      (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
    );
  },
);

void test(
  "a waiter prepares its synced temp file once, not once per poll, while a live holder holds the lock",
  testTimeout(30_000),
  async (t) => {
    const stateDir = makeState(t);
    const first = tryAcquireWorktreeClaim(stateDir, WORKTREE_ID);
    if (first.status !== "acquired") assert.fail("the first acquirer must win the claim");
    const claimsDir = claimsDirOf(stateDir);
    const tempNames = (): string[] =>
      readdirSync(claimsDir).filter((name) => name.startsWith(".claim.tmp-"));
    const waiter = acquireWorktreeClaim(stateDir, WORKTREE_ID, { waitMs: 800 });
    const expired = assert.rejects(
      waiter,
      (error: unknown) => error instanceof RealmError && error.code === "LOCK_CONFLICT",
    );
    // Real timers are the mechanism under test here: the waiter's poll and backoff run on the
    // wall clock against the real filesystem, so fake timers cannot drive this. The sleeps only
    // let wall-clock polls happen; every assertion below reads observed filesystem state.
    await new Promise<void>((resolve) => { setTimeout(resolve, 60); });
    const duringFirst = tempNames();
    assert.equal(duringFirst.length, 1, "the waiter must hold exactly one prepared temp file");
    const firstName = duringFirst[0];
    if (firstName === undefined) assert.fail("the waiter must hold a prepared temp file");
    const firstStat = lstatSync(join(claimsDir, firstName));
    await new Promise<void>((resolve) => { setTimeout(resolve, 200); });
    const duringSecond = tempNames();
    assert.deepEqual(duringSecond, duringFirst);
    const secondStat = lstatSync(join(claimsDir, firstName));
    assert.equal(secondStat.ino, firstStat.ino);
    assert.equal(secondStat.mtimeMs, firstStat.mtimeMs);
    assert.equal(secondStat.size, firstStat.size);
    await expired;
    assert.deepEqual(tempNames(), [], "the prepared temp file is removed when the wait expires");
    first.handle.release();
  },
);
