// Phase 93 completion wiring: the event-driven rollback receipt enqueue
// (seams.ts enqueueRollbackReceiptDigest, called by the daemon's
// rollback-execute case after a successful execute). It enqueues the
// rollbackReceiptDigest on the session ledger, skips fail-closed without a
// pseudonym, and reports failures as outcomes instead of throwing, so the
// daemon can warn without ever failing the rollback itself.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildEquivocationEvidence, doctorDigest, equivocationDigest, principalBatchDigest, rollbackReceiptDigest, verifyAnchorDigest } from "../../src/audit/anchor-digests.js";
import { CheckpointLedger, anchorJobsOfKind, receiptIdForCadenceAnchor } from "../../src/audit/checkpoint-chain.js";
import { merkleRoot } from "../../src/audit/anchor.js";
import { AUDIT_LINE_MAX_BYTES } from "../../src/audit/chain.js";
import { enqueueRollbackReceiptDigest, startAnchorCadence, type AnchorCadenceSources } from "../../src/daemon/seams.js";
import type { SessionEntry } from "../../src/daemon/sessions.js";
import { boundedWait, pollUntil, testTimeout } from "../support/timing.js";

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

const GENESIS_PREV = "0".repeat(64);
const OTHER_HEAD = "b".repeat(64);

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// Seeds the session audit file the cadence tick's bounded tail scan reads:
// hand-chained lines (seq/prev/tool) written verbatim, fork included.
function seedAuditFile(stateDir: string, lines: readonly string[]): void {
  mkdirSync(join(stateDir, "audit"), { recursive: true });
  writeFileSync(join(stateDir, "audit", `${SID}.jsonl`), `${lines.join("\n")}\n`);
}

function forkedTail(): { readonly lines: string[]; readonly digest: string } {
  const seq1 = JSON.stringify({ seq: 1, prev: GENESIS_PREV, tool: "write" });
  const a = JSON.stringify({ seq: 2, prev: sha256(seq1), tool: "write" });
  const b = JSON.stringify({ seq: 2, prev: sha256(seq1), tool: "read" });
  const evidence = buildEquivocationEvidence({
    seq: 2,
    a: { prev: sha256(seq1), lineSha256: sha256(a) },
    b: { prev: sha256(seq1), lineSha256: sha256(b) },
  });
  return { lines: [seq1, a, b], digest: equivocationDigest(evidence) };
}

function cleanTail(): string[] {
  const seq1 = JSON.stringify({ seq: 1, prev: GENESIS_PREV, tool: "write" });
  const seq2 = JSON.stringify({ seq: 2, prev: sha256(seq1), tool: "write" });
  const seq3 = JSON.stringify({ seq: 3, prev: sha256(seq2), tool: "read" });
  return [seq1, seq2, seq3];
}

const DID_A = `did:key:z${"1".repeat(44)}`;
const DID_B = `did:key:z${"2".repeat(44)}`;
const DID_C = `did:key:z${"3".repeat(44)}`;
const textEncoder = new TextEncoder();

// One hand-chained audit line, optionally stamping a principal did.
function chainedLine(seq: number, prev: string, did: string | undefined): string {
  return JSON.stringify({ seq, prev, ...(did === undefined ? {} : { did }), tool: "write" });
}

function appendAuditLines(stateDir: string, lines: readonly string[]): void {
  let text = "";
  for (const line of lines) {
    text += `${line}\n`;
  }
  appendFileSync(join(stateDir, "audit", `${SID}.jsonl`), text);
}

function rootHexOf(lines: readonly string[]): string {
  return Buffer.from(merkleRoot(lines.map((line) => textEncoder.encode(line)))).toString("hex");
}

// Starts the cadence with a doctor supplier that signals each tick after
// the per-session digests (principal batch included) have run, so awaiting
// `ticked` lands past the first tick's enqueues with no wall-clock wait.
// metricsOf throws, contained per digest (F-4), as in the tests above.
function startGatedCadence(stateDir: string, ledger: CheckpointLedger, sources: AnchorCadenceSources): { readonly stop: () => void; readonly ticked: Promise<boolean> } {
  const entry = { sessionId: SID, handle: { ledger } } as unknown as SessionEntry;
  let resolveTick!: (value: boolean) => void;
  const ticked = new Promise<boolean>((resolve) => {
    resolveTick = resolve;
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
      ...sources,
      doctorChecksOf: () => {
        resolveTick(true);
        return [];
      },
    },
  });
  return { stop, ticked };
}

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

void test("93 cadence tick: a forked audit tail enqueues one pending equivocation job at the evidence digest", testTimeout(30_000), async (t) => {
  const stateDir = makeStateDir(t);
  const forked = forkedTail();
  seedAuditFile(stateDir, forked.lines);
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID });
  const entry = { sessionId: SID, handle: { ledger } } as unknown as SessionEntry;
  let resolveTick!: (value: boolean) => void;
  const ticked = new Promise<boolean>((resolve) => {
    resolveTick = resolve;
  });
  const stop = startAnchorCadence({
    intervalMs: 5,
    stateDir,
    pseudonymOf: () => PSEUDONYM,
    // metricsOf throws: contained per digest (F-4), so the tick still reaches
    // the doctor supplier that gates this test.
    metricsOf: () => {
      throw new Error("metrics unavailable");
    },
    entriesOf: () => [entry],
    // No equivocationOf supplier: the tick's own bounded tail scan is the
    // production source. The doctor supplier runs later in the same
    // synchronous tick, so resolving here gates the equivocation enqueue.
    sources: {
      doctorChecksOf: () => {
        resolveTick(true);
        return [];
      },
    },
  });
  t.after(stop);
  assert.equal(await boundedWait(ticked, "the cadence tick past the equivocation scan"), true);
  stop();
  const jobs = anchorJobsOfKind(stateDir, SID, "equivocation");
  assert.equal(jobs.length, 1, "the seeded fork mints exactly one equivocation job");
  const job = jobs[0];
  assert.ok(job !== undefined, "the equivocation job exists");
  assert.equal(job.state, "pending", "no publisher configured, so the job stays pending");
  assert.equal(job.record.rootSha256, forked.digest);
  assert.equal(verifyAnchorDigest("equivocation", forked.digest, job.record), true);
});

void test("93 cadence tick: a clean audit tail enqueues no equivocation job", testTimeout(30_000), async (t) => {
  const stateDir = makeStateDir(t);
  seedAuditFile(stateDir, cleanTail());
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID });
  const entry = { sessionId: SID, handle: { ledger } } as unknown as SessionEntry;
  let resolveTick!: (value: boolean) => void;
  const ticked = new Promise<boolean>((resolve) => {
    resolveTick = resolve;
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
      doctorChecksOf: () => {
        resolveTick(true);
        return [];
      },
    },
  });
  t.after(stop);
  assert.equal(await boundedWait(ticked, "the cadence tick past the equivocation scan"), true);
  stop();
  assert.equal(anchorJobsOfKind(stateDir, SID, "heartbeat").length, 1, "the tick ran over the clean head");
  assert.equal(anchorJobsOfKind(stateDir, SID, "equivocation").length, 0, "clean lines are no evidence");
});

void test("93 cadence tick: an equivocationOf supplier's evidence enqueues at the equivocation digest", testTimeout(30_000), async (t) => {
  const stateDir = makeStateDir(t);
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID });
  const entry = { sessionId: SID, handle: { ledger } } as unknown as SessionEntry;
  const evidence = buildEquivocationEvidence({
    seq: 2,
    a: { prev: HEAD, lineSha256: HEAD },
    b: { prev: OTHER_HEAD, lineSha256: OTHER_HEAD },
  });
  const digest = equivocationDigest(evidence);
  let resolveTick!: (value: boolean) => void;
  const ticked = new Promise<boolean>((resolve) => {
    resolveTick = resolve;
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
      // The supplier resolves during the tick, before the synchronous
      // enqueue, so awaiting it lands after the job is minted.
      equivocationOf: (sessionId) => {
        assert.equal(sessionId, SID);
        resolveTick(true);
        return [evidence];
      },
    },
  });
  t.after(stop);
  assert.equal(await boundedWait(ticked, "the cadence equivocation supplier"), true);
  stop();
  const jobs = anchorJobsOfKind(stateDir, SID, "equivocation");
  assert.equal(jobs.length, 1);
  const job = jobs[0];
  assert.ok(job !== undefined, "the equivocation job exists");
  assert.equal(job.record.rootSha256, digest);
  assert.equal(verifyAnchorDigest("equivocation", digest, job.record), true);
});

void test("93 cadence tick: a throwing equivocationOf supplier is contained and the tick continues (F-4)", testTimeout(30_000), async (t) => {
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
      // Signals before it throws, so the signal proves the tick reached it.
      equivocationOf: () => {
        resolveTick(true);
        throw new Error("boom raw runtime text");
      },
      // Runs after the equivocation supplier in the same tick (F-4): its
      // signal proves the throw was contained per digest.
      binaryDigestsOf: () => {
        resolveContinued(true);
        return [];
      },
    },
  });
  t.after(stop);
  assert.equal(await boundedWait(ticked, "the throwing cadence equivocation supplier"), true);
  assert.equal(await boundedWait(continued, "the cadence tick continuation past the throwing equivocation supplier"), true);
  stop();
  assert.equal(anchorJobsOfKind(stateDir, SID, "equivocation").length, 0);
  assert.equal(anchorJobsOfKind(stateDir, SID, "binary-digests").length, 0);
});

void test("93 cadence tick: a two-principal window enqueues one principal-batch job at the grouped segment-root digest", testTimeout(30_000), async (t) => {
  const stateDir = makeStateDir(t);
  // Seeded before cadence start: pre-existing, so unattested in the first
  // window (the offset initialises to the file size at cadence start).
  const seq1 = chainedLine(1, GENESIS_PREV, DID_A);
  seedAuditFile(stateDir, [seq1]);
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID });
  const started = startGatedCadence(stateDir, ledger, {});
  t.after(started.stop);
  // Appended after cadence start, before the first tick: seq3 carries no
  // did and seq5 a malformed one, so both are excluded from every root.
  const seq2 = chainedLine(2, sha256(seq1), DID_A);
  const seq3 = chainedLine(3, sha256(seq2), undefined);
  const seq4 = chainedLine(4, sha256(seq3), DID_B);
  const seq5 = chainedLine(5, sha256(seq4), "did:key:not-a-principal");
  const seq6 = chainedLine(6, sha256(seq5), DID_A);
  appendAuditLines(stateDir, [seq2, seq3, seq4, seq5, seq6]);
  assert.equal(await boundedWait(started.ticked, "the cadence tick past the principal window"), true);
  started.stop();
  const digest = principalBatchDigest([
    { principal: DID_A, rootSha256: rootHexOf([seq2, seq6]) },
    { principal: DID_B, rootSha256: rootHexOf([seq4]) },
  ]);
  const jobs = anchorJobsOfKind(stateDir, SID, "principal-batch");
  assert.equal(jobs.length, 1, "the two-principal window mints exactly one principal-batch job");
  const job = jobs[0];
  assert.ok(job !== undefined, "the principal-batch job exists");
  assert.equal(job.state, "pending", "no publisher configured, so the job stays pending");
  assert.equal(job.record.rootSha256, digest);
  assert.equal(verifyAnchorDigest("principal-batch", digest, job.record), true);
});

void test("93 cadence tick: an empty principal window enqueues no principal-batch job", testTimeout(30_000), async (t) => {
  const stateDir = makeStateDir(t);
  const seq1 = chainedLine(1, GENESIS_PREV, DID_A);
  seedAuditFile(stateDir, [seq1]);
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID });
  const started = startGatedCadence(stateDir, ledger, {});
  t.after(started.stop);
  assert.equal(await boundedWait(started.ticked, "the cadence tick over the empty principal window"), true);
  started.stop();
  assert.equal(anchorJobsOfKind(stateDir, SID, "heartbeat").length, 1, "the tick ran over the seeded head");
  assert.equal(anchorJobsOfKind(stateDir, SID, "principal-batch").length, 0, "pre-existing lines are unattested and an empty batch is never built");
});

void test("93 cadence tick: a window with no did:key line enqueues no principal-batch job", testTimeout(30_000), async (t) => {
  const stateDir = makeStateDir(t);
  const seq1 = chainedLine(1, GENESIS_PREV, undefined);
  seedAuditFile(stateDir, [seq1]);
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID });
  const started = startGatedCadence(stateDir, ledger, {});
  t.after(started.stop);
  const seq2 = chainedLine(2, sha256(seq1), undefined);
  const seq3 = chainedLine(3, sha256(seq2), "did:key:not-a-principal");
  appendAuditLines(stateDir, [seq2, seq3]);
  assert.equal(await boundedWait(started.ticked, "the cadence tick past the no-did window"), true);
  started.stop();
  assert.equal(anchorJobsOfKind(stateDir, SID, "heartbeat").length, 1, "the tick ran over the appended head");
  assert.equal(anchorJobsOfKind(stateDir, SID, "principal-batch").length, 0, "lines without a valid did are excluded, never attested");
});

void test("93 cadence tick: a principalBatchOf supplier overrides the per-tick window scan", testTimeout(30_000), async (t) => {
  const stateDir = makeStateDir(t);
  const seq1 = chainedLine(1, GENESIS_PREV, undefined);
  seedAuditFile(stateDir, [seq1]);
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID });
  const started = startGatedCadence(stateDir, ledger, {
    principalBatchOf: (sessionId) => {
      assert.equal(sessionId, SID);
      return [{ principal: DID_C, rootSha256: HEAD }];
    },
  });
  t.after(started.stop);
  const seq2 = chainedLine(2, sha256(seq1), DID_A);
  appendAuditLines(stateDir, [seq2]);
  assert.equal(await boundedWait(started.ticked, "the cadence tick past the principal supplier"), true);
  started.stop();
  const digest = principalBatchDigest([{ principal: DID_C, rootSha256: HEAD }]);
  const jobs = anchorJobsOfKind(stateDir, SID, "principal-batch");
  assert.equal(jobs.length, 1, "the supplier batch mints exactly one principal-batch job");
  const job = jobs[0];
  assert.ok(job !== undefined, "the principal-batch job exists");
  assert.equal(job.record.rootSha256, digest, "the supplier digest wins over the appended did line");
  assert.notEqual(job.record.rootSha256, principalBatchDigest([{ principal: DID_A, rootSha256: rootHexOf([seq2]) }]), "the window scan did not run");
  assert.equal(verifyAnchorDigest("principal-batch", digest, job.record), true);
});

void test("93 cadence tick: an over-bound audit line is consumed and dropped and later lines attest on a later tick (F-1/F-5)", testTimeout(30_000), async function (t) {
  const stateDir = makeStateDir(t);
  const seq1 = chainedLine(1, GENESIS_PREV, DID_A);
  seedAuditFile(stateDir, [seq1]);
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID });
  const started = startGatedCadence(stateDir, ledger, {});
  t.after(started.stop);
  const oversized = "x".repeat(AUDIT_LINE_MAX_BYTES + 1);
  const seq2 = chainedLine(2, sha256(oversized), DID_A);
  const seq3 = chainedLine(3, sha256(seq2), DID_B);
  appendAuditLines(stateDir, [oversized, seq2, seq3]);
  assert.equal(await boundedWait(started.ticked, "the cadence tick past the over-bound line"), true);
  await pollUntil(function () { return anchorJobsOfKind(stateDir, SID, "principal-batch").length === 1; }, "the principal-batch job past the over-bound line");
  started.stop();
  const digest = principalBatchDigest([
    { principal: DID_A, rootSha256: rootHexOf([seq2]) },
    { principal: DID_B, rootSha256: rootHexOf([seq3]) },
  ]);
  const jobs = anchorJobsOfKind(stateDir, SID, "principal-batch");
  assert.equal(jobs.length, 1, "the over-bound line is dropped and the following lines attest");
  const job = jobs[0];
  assert.ok(job !== undefined, "the principal-batch job exists");
  assert.equal(job.record.rootSha256, digest);
});

void test("93 cadence tick: an over-bound line charges the byte budget, so at most one drops per tick (F-5)", testTimeout(30_000), async function (t) {
  const stateDir = makeStateDir(t);
  const seq1 = chainedLine(1, GENESIS_PREV, DID_A);
  seedAuditFile(stateDir, [seq1]);
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID });
  const started = startGatedCadence(stateDir, ledger, {});
  t.after(started.stop);
  const oversized = "x".repeat(AUDIT_LINE_MAX_BYTES + 1);
  const seq2 = chainedLine(2, sha256(oversized), DID_A);
  appendAuditLines(stateDir, [oversized, oversized, seq2]);
  assert.equal(await boundedWait(started.ticked, "the cadence tick past the first over-bound line"), true);
  assert.equal(anchorJobsOfKind(stateDir, SID, "principal-batch").length, 0, "the first tick drops only the first over-bound line and seq2 waits");
  await pollUntil(function () { return anchorJobsOfKind(stateDir, SID, "principal-batch").length === 1; }, "the principal-batch job after the over-bound lines drain");
  started.stop();
  const job = anchorJobsOfKind(stateDir, SID, "principal-batch")[0];
  assert.ok(job !== undefined, "the principal-batch job exists");
  assert.equal(job.record.rootSha256, principalBatchDigest([{ principal: DID_A, rootSha256: rootHexOf([seq2]) }]));
});

void test("93 cadence tick: a within-bound line over the remaining byte budget defers one tick, then attests (F-9)", testTimeout(30_000), async function (t) {
  const stateDir = makeStateDir(t);
  const seq1 = chainedLine(1, GENESIS_PREV, DID_A);
  seedAuditFile(stateDir, [seq1]);
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID });
  const started = startGatedCadence(stateDir, ledger, {});
  t.after(started.stop);
  const template = JSON.stringify({ seq: 2, prev: sha256(seq1), did: DID_A, filler: "", tool: "write" });
  const seq2 = JSON.stringify({ seq: 2, prev: sha256(seq1), did: DID_A, filler: "x".repeat(AUDIT_LINE_MAX_BYTES - 100 - Buffer.byteLength(template)), tool: "write" });
  const seq3 = chainedLine(3, sha256(seq2), DID_B);
  assert.equal(Buffer.byteLength(seq2), AUDIT_LINE_MAX_BYTES - 100, "seq2 is within the line bound, 100 bytes under the tick cap");
  assert.ok(Buffer.byteLength(seq2) + Buffer.byteLength(seq3) > AUDIT_LINE_MAX_BYTES, "seq3 exceeds the first tick's remaining budget");
  appendAuditLines(stateDir, [seq2, seq3]);
  assert.equal(await boundedWait(started.ticked, "the cadence tick that attests seq2 and defers seq3"), true);
  const firstJobs = anchorJobsOfKind(stateDir, SID, "principal-batch");
  assert.equal(firstJobs.length, 1, "the first tick attests seq2 only; seq3 stays unconsumed");
  const firstJob = firstJobs[0];
  assert.ok(firstJob !== undefined, "the first principal-batch job exists");
  assert.equal(firstJob.record.rootSha256, principalBatchDigest([{ principal: DID_A, rootSha256: rootHexOf([seq2]) }]));
  await pollUntil(function () { return anchorJobsOfKind(stateDir, SID, "principal-batch").length === 2; }, "the principal-batch job for the deferred line on the next tick");
  started.stop();
  const jobs = anchorJobsOfKind(stateDir, SID, "principal-batch");
  assert.equal(jobs.length, 2, "seq3 attests on the next tick, where the budget resets and it fits alone");
  const secondJob = jobs[1];
  assert.ok(secondJob !== undefined, "the second principal-batch job exists");
  assert.equal(secondJob.record.rootSha256, principalBatchDigest([{ principal: DID_B, rootSha256: rootHexOf([seq3]) }]));
});

void test("93 cadence tick: a truncated final line stays unconsumed until terminated, then attests (F-6)", testTimeout(30_000), async function (t) {
  const stateDir = makeStateDir(t);
  const seq1 = chainedLine(1, GENESIS_PREV, DID_A);
  seedAuditFile(stateDir, [seq1]);
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID });
  const started = startGatedCadence(stateDir, ledger, {});
  t.after(started.stop);
  const seq2 = chainedLine(2, sha256(seq1), DID_A);
  const seq3 = chainedLine(3, sha256(seq2), DID_B);
  const auditPath = join(stateDir, "audit", `${SID}.jsonl`);
  appendFileSync(auditPath, `${seq2}\n${seq3.slice(0, 20)}`);
  assert.equal(await boundedWait(started.ticked, "the cadence tick past the truncated line"), true);
  const firstJobs = anchorJobsOfKind(stateDir, SID, "principal-batch");
  assert.equal(firstJobs.length, 1, "the complete line attests and the truncated tail is not attested");
  const firstJob = firstJobs[0];
  assert.ok(firstJob !== undefined, "the first principal-batch job exists");
  assert.equal(firstJob.record.rootSha256, principalBatchDigest([{ principal: DID_A, rootSha256: rootHexOf([seq2]) }]));
  appendFileSync(auditPath, `${seq3.slice(20)}\n`);
  await pollUntil(function () { return anchorJobsOfKind(stateDir, SID, "principal-batch").length === 2; }, "the principal-batch job for the terminated line");
  started.stop();
  const jobs = anchorJobsOfKind(stateDir, SID, "principal-batch");
  assert.equal(jobs.length, 2, "the terminated line attests on a later tick from its unconsumed start");
  const secondJob = jobs[1];
  assert.ok(secondJob !== undefined, "the second principal-batch job exists");
  assert.equal(secondJob.record.rootSha256, principalBatchDigest([{ principal: DID_B, rootSha256: rootHexOf([seq3]) }]));
});

void test("93 cadence tick: an unterminated over-bound line stays unconsumed until terminated, then drops (F-6/F-1)", testTimeout(30_000), async function (t) {
  const stateDir = makeStateDir(t);
  const seq1 = chainedLine(1, GENESIS_PREV, DID_A);
  seedAuditFile(stateDir, [seq1]);
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID });
  const started = startGatedCadence(stateDir, ledger, {});
  t.after(started.stop);
  const oversized = "x".repeat(AUDIT_LINE_MAX_BYTES + 1);
  const seq2 = chainedLine(2, sha256(oversized), DID_A);
  const auditPath = join(stateDir, "audit", `${SID}.jsonl`);
  appendFileSync(auditPath, oversized);
  assert.equal(await boundedWait(started.ticked, "the cadence tick at the unterminated over-bound line"), true);
  assert.equal(anchorJobsOfKind(stateDir, SID, "principal-batch").length, 0, "the unterminated over-bound line is neither consumed nor attested");
  appendFileSync(auditPath, `\n${seq2}\n`);
  await pollUntil(function () { return anchorJobsOfKind(stateDir, SID, "principal-batch").length === 1; }, "the principal-batch job past the terminated over-bound line");
  started.stop();
  const job = anchorJobsOfKind(stateDir, SID, "principal-batch")[0];
  assert.ok(job !== undefined, "the principal-batch job exists");
  assert.equal(job.record.rootSha256, principalBatchDigest([{ principal: DID_A, rootSha256: rootHexOf([seq2]) }]), "the terminated over-bound line drops and seq2 attests");
});
