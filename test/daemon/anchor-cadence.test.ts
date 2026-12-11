// Phase 93 completion wiring: the event-driven rollback receipt enqueue
// (seams.ts enqueueRollbackReceiptDigest, called by the daemon's
// rollback-execute case after a successful execute). It enqueues the
// rollbackReceiptDigest on the session ledger, skips fail-closed without a
// pseudonym, and reports failures as outcomes instead of throwing, so the
// daemon can warn without ever failing the rollback itself.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { doctorDigest, rollbackReceiptDigest, verifyAnchorDigest } from "../../src/audit/anchor-digests.js";
import { CheckpointLedger, anchorJobsOfKind, receiptIdForCadenceAnchor } from "../../src/audit/checkpoint-chain.js";
import { enqueueRollbackReceiptDigest, startAnchorCadence } from "../../src/daemon/seams.js";
import type { SessionEntry } from "../../src/daemon/sessions.js";
import { boundedWait, testTimeout } from "../support/timing.js";

const SID = "s3-cadence";
const PSEUDONYM = "0123456789abcdef";
const HEAD = "a".repeat(64);

function makeStateDir(t: TestContext): string {
  const base = mkdtempSync(join(tmpdir(), "realm-cadence-hook-"));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  return join(base, "state");
}

const RECEIPT = {
  planDigest: HEAD,
  done: [{ seq: 2, kind: "restore" }],
  blockedAt: null,
  pending: [4],
};

void test("93 rollback hook: a receipt with a pseudonym enqueues one pending rollback job at the receipt digest", (t) => {
  const stateDir = makeStateDir(t);
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID });
  const digest = rollbackReceiptDigest(RECEIPT);
  const outcome = enqueueRollbackReceiptDigest({
    ledger,
    sessionId: SID,
    receipt: RECEIPT,
    pseudonymOf: () => PSEUDONYM,
  });
  assert.deepEqual(outcome, { outcome: "enqueued", receiptId: receiptIdForCadenceAnchor(SID, "rollback", digest) });
  const jobs = anchorJobsOfKind(stateDir, SID, "rollback");
  assert.equal(jobs.length, 1);
  const job = jobs[0];
  assert.ok(job !== undefined, "the rollback job exists");
  assert.equal(job.state, "pending", "no publisher configured, so the job stays pending");
  assert.equal(job.record.rootSha256, digest);
  assert.equal(verifyAnchorDigest("rollback", digest, job.record), true);
});

void test("93 rollback hook: without a pseudonym the enqueue is skipped and nothing is minted", (t) => {
  const absent = makeStateDir(t);
  const absentLedger = new CheckpointLedger({ stateDir: absent, sessionId: SID });
  assert.deepEqual(enqueueRollbackReceiptDigest({ ledger: absentLedger, sessionId: SID, receipt: RECEIPT }), {
    outcome: "skipped",
  });
  assert.equal(anchorJobsOfKind(absent, SID, "rollback").length, 0);

  const unresolved = makeStateDir(t);
  const unresolvedLedger = new CheckpointLedger({ stateDir: unresolved, sessionId: SID });
  assert.deepEqual(
    enqueueRollbackReceiptDigest({ ledger: unresolvedLedger, sessionId: SID, receipt: RECEIPT, pseudonymOf: () => undefined }),
    { outcome: "skipped" },
  );
  assert.equal(anchorJobsOfKind(unresolved, SID, "rollback").length, 0);
});

void test("93 rollback hook: a malformed receipt or a throwing resolver fails as an outcome, never a throw, and leaks no raw text", (t) => {
  const stateDir = makeStateDir(t);
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID });
  const malformed = enqueueRollbackReceiptDigest({
    ledger,
    sessionId: SID,
    receipt: { ...RECEIPT, planDigest: "nope" },
    pseudonymOf: () => PSEUDONYM,
  });
  assert.deepEqual(malformed, { outcome: "failed", code: "SCHEMA_INVALID" });
  assert.equal(anchorJobsOfKind(stateDir, SID, "rollback").length, 0);

  const throwing = enqueueRollbackReceiptDigest({
    ledger,
    sessionId: SID,
    receipt: RECEIPT,
    pseudonymOf: () => {
      throw new Error("boom raw runtime text");
    },
  });
  assert.deepEqual(throwing, { outcome: "failed", code: "AUDIT_WRITE_FAILED" });
  assert.doesNotMatch(JSON.stringify(throwing), /boom|raw runtime/);
  assert.equal(anchorJobsOfKind(stateDir, SID, "rollback").length, 0);
});

void test("93 cadence tick: the doctorChecksOf snapshot enqueues one pending doctor job at the doctor digest", testTimeout(30_000), async (t) => {
  const stateDir = makeStateDir(t);
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID });
  const rows = [
    { id: "policy-file", status: "pass", detail: "policy is valid" },
    { id: "podman", status: "warn", detail: "podman socket is not answering" },
  ];
  const entry = { sessionId: SID, handle: { ledger } } as unknown as SessionEntry;
  let resolveTick!: (value: boolean) => void;
  const ticked = new Promise<boolean>((resolve) => {
    resolveTick = resolve;
  });
  const stop = startAnchorCadence({
    intervalMs: 5,
    stateDir,
    pseudonymOf: () => PSEUDONYM,
    // metricsOf throws: contained per digest (F-4), so the doctor supplier
    // later in the same tick still runs. Asserted below via zero metrics jobs.
    metricsOf: () => {
      throw new Error("metrics unavailable");
    },
    entriesOf: () => [entry],
    sources: {
      doctorChecksOf: () => {
        resolveTick(true);
        return rows;
      },
    },
  });
  t.after(stop);
  // The supplier resolves during the tick, before the synchronous enqueue, so
  // awaiting it lands after the doctor job is minted with no wall-clock wait.
  // boundedWait fail-fasts (and its ref'd timer keeps the loop alive while the
  // cadence's own timer is unref'd) instead of hanging to a runner cancel.
  assert.equal(await boundedWait(ticked, "the cadence doctor supplier"), true);
  stop();
  assert.equal(anchorJobsOfKind(stateDir, SID, "metrics").length, 0, "the throwing metrics source minted nothing");
  const jobs = anchorJobsOfKind(stateDir, SID, "doctor");
  assert.equal(jobs.length, 1);
  const job = jobs[0];
  assert.ok(job !== undefined, "the doctor job exists");
  assert.equal(job.state, "pending", "no publisher configured, so the job stays pending");
  const digest = doctorDigest(rows);
  assert.equal(job.record.rootSha256, digest);
  assert.equal(verifyAnchorDigest("doctor", digest, job.record), true);
});

void test("93 cadence tick: a throwing source is contained as a skipped tick and never escapes the timer (F-2)", testTimeout(30_000), async (t) => {
  const stateDir = makeStateDir(t);
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID });
  const entry = { sessionId: SID, handle: { ledger } } as unknown as SessionEntry;
  let resolveTick!: (value: boolean) => void;
  const ticked = new Promise<boolean>((resolve) => {
    resolveTick = resolve;
  });
  let resolveContinued!: (value: boolean) => void;
  const continued = new Promise<boolean>((resolve) => {
    resolveContinued = resolve;
  });
  const stop = startAnchorCadence({
    intervalMs: 5,
    stateDir,
    pseudonymOf: () => PSEUDONYM,
    metricsOf: () => {
      throw new Error("metrics unavailable");
    },
    entriesOf: () => [entry],
    sources: {
      // The throwing path is this test's explicit subject: the supplier
      // signals before it throws, so the signal proves the tick reached it.
      doctorChecksOf: () => {
        resolveTick(true);
        throw new Error("boom raw runtime text");
      },
      // Runs after the doctor supplier in the same tick (F-4): its signal
      // proves the throw was contained per digest and did not abort the tick.
      binaryDigestsOf: () => {
        resolveContinued(true);
        return [];
      },
    },
  });
  t.after(stop);
  // boundedWait fail-fasts (and its ref'd timer keeps the loop alive while the
  // cadence's own timer is unref'd) instead of hanging to a runner cancel. The
  // throw never escapes the interval callback: an escape would crash this
  // test process, and reaching the assertions proves containment.
  assert.equal(await boundedWait(ticked, "the throwing cadence doctor supplier"), true);
  assert.equal(await boundedWait(continued, "the cadence tick continuation past the throwing doctor supplier"), true);
  stop();
  assert.equal(anchorJobsOfKind(stateDir, SID, "doctor").length, 0);
  assert.equal(anchorJobsOfKind(stateDir, SID, "binary-digests").length, 0);
});
