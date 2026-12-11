// Phase 93 (V14-TEE): the pure cadence digest builders over redacted inputs, the
// queue-local kind fold, and the fail-closed enqueue path. Each builder is pinned
// deterministic and order-insensitive where it sorts; malformed inputs throw
// SCHEMA_INVALID; queued cadence records are version-3 memos carrying no session id.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnchorError, encodeMemo, MEMO_MAX_BYTES } from "../../src/audit/anchor.js";
import {
  binaryDigestsDigest,
  buildEquivocationEvidence,
  doctorDigest,
  equivocationDigest,
  headPinDigest,
  heartbeatDigest,
  hostBootHeadDigest,
  metricsDigest,
  principalBatchDigest,
  rollbackReceiptDigest,
  verifyAnchorDigest,
  ANCHOR_JOB_KINDS,
} from "../../src/audit/anchor-digests.js";
import { appendAudit } from "../../src/audit/log.js";
import { createMetrics } from "../../src/observe/metrics.js";
import { CheckpointLedger, anchorJobsOfKind, receiptIdForCadenceAnchor } from "../../src/audit/checkpoint-chain.js";

const SID = "s3-cadence";
const PSEUDONYM = "0123456789abcdef";
const HEAD = "a".repeat(64);
const OTHER = "b".repeat(64);
const DID_A = `did:key:z${"1".repeat(32)}`;
const DID_B = `did:key:z${"2".repeat(32)}`;

function schemaInvalid(fn: () => unknown): void {
  assert.throws(fn, (error: unknown) => error instanceof AnchorError && error.code === "SCHEMA_INVALID");
}

function makeStateDir(t: TestContext): string {
  const base = mkdtempSync(join(tmpdir(), "realm-cadence-"));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  return join(base, "state");
}

let callSeq = 0;
function writeOkPair(stateDir: string): void {
  callSeq += 1;
  const correlationId = `call-${String(callSeq)}`;
  appendAudit(stateDir, { sessionId: SID, tool: "write", outcome: "ok", phase: "admission", correlationId, path: "doc.txt", sha256: HEAD });
  appendAudit(stateDir, { sessionId: SID, tool: "write", outcome: "ok", phase: "result", correlationId, path: "doc.txt", bytes: 7, sha256: HEAD });
}

void test("93 heartbeat/head-pin: deterministic, domain-separated, and shape-checked", () => {
  const heartbeat = heartbeatDigest({ seq: 3, headSha256: HEAD, pseudonym: PSEUDONYM });
  assert.equal(heartbeat, heartbeatDigest({ seq: 3, headSha256: HEAD, pseudonym: PSEUDONYM }));
  assert.match(heartbeat, /^[0-9a-f]{64}$/);
  const pin = headPinDigest({ seq: 3, hash: HEAD });
  assert.equal(pin, headPinDigest({ seq: 3, hash: HEAD }));
  assert.notEqual(heartbeat, pin, "same seq+hash under different kinds must not collide");
  assert.notEqual(pin, headPinDigest({ seq: 4, hash: HEAD }));
  schemaInvalid(() => heartbeatDigest({ seq: 0, headSha256: HEAD, pseudonym: PSEUDONYM }));
  schemaInvalid(() => heartbeatDigest({ seq: 3, headSha256: "zz", pseudonym: PSEUDONYM }));
  schemaInvalid(() => heartbeatDigest({ seq: 3, headSha256: HEAD, pseudonym: SID }));
  schemaInvalid(() => headPinDigest({ seq: 3, hash: HEAD.toUpperCase() }));
});

void test("93 metrics: volatile keys are excluded and counters are committed", () => {
  const metrics = createMetrics({ now: () => new Date("2026-12-10T00:00:00.000Z"), monotonicMs: () => 1000 });
  metrics.recordTool("write", "done", 5);
  const first = metrics.snapshot();
  const shifted = { ...first, startedAt: "2030-01-01T00:00:00.000Z", now: "2030-01-01T00:01:00.000Z", uptimeMs: 999_999 };
  assert.equal(metricsDigest(first), metricsDigest(shifted));
  metrics.recordTool("write", "done", 5);
  assert.notEqual(metricsDigest(first), metricsDigest(metrics.snapshot()));
});

void test("93 doctor/binary/host-boot: sorted, deduplicated-by-rejection, full digests", () => {
  const doctor = [
    { id: "podman", status: "pass", detail: "ok" },
    { id: "anchor", status: "warn", detail: "2 pending" },
  ];
  assert.equal(doctorDigest(doctor), doctorDigest([...doctor].reverse()));
  schemaInvalid(() => doctorDigest([]));
  schemaInvalid(() => doctorDigest([{ id: "x", status: "skip", detail: "d" }]));
  schemaInvalid(() => doctorDigest([...doctor, doctor[0] as (typeof doctor)[number]]));

  const binaries = [
    { name: "podman", sha256: OTHER },
    { name: "openshell", sha256: HEAD },
  ];
  assert.equal(binaryDigestsDigest(binaries), binaryDigestsDigest([...binaries].reverse()));
  assert.notEqual(binaryDigestsDigest(binaries), binaryDigestsDigest([binaries[0] as (typeof binaries)[0]]));
  schemaInvalid(() => binaryDigestsDigest([{ name: "../podman", sha256: HEAD }]));
  schemaInvalid(() => binaryDigestsDigest([{ name: "podman", sha256: HEAD.slice(0, 12) }]));

  assert.equal(hostBootHeadDigest(HEAD), hostBootHeadDigest(HEAD));
  assert.notEqual(hostBootHeadDigest(HEAD), hostBootHeadDigest(OTHER));
  schemaInvalid(() => hostBootHeadDigest(""));
});

void test("93 rollback/principal: receipt hash commits plan+facts; principals sort by did", () => {
  const input = {
    planDigest: HEAD,
    done: [{ seq: 2, kind: "restore" as const }],
    blockedAt: null,
    pending: [4],
  };
  const digest = rollbackReceiptDigest(input);
  assert.equal(digest, rollbackReceiptDigest(input));
  assert.notEqual(digest, rollbackReceiptDigest({ ...input, pending: [5] }));
  assert.notEqual(digest, rollbackReceiptDigest({ ...input, planDigest: OTHER }));
  schemaInvalid(() => rollbackReceiptDigest({ ...input, planDigest: "nope" }));

  const entries = [
    { principal: DID_B, rootSha256: OTHER },
    { principal: DID_A, rootSha256: HEAD },
  ];
  assert.equal(principalBatchDigest(entries), principalBatchDigest([...entries].reverse()));
  schemaInvalid(() => principalBatchDigest([...entries, entries[0] as (typeof entries)[0]]));
  schemaInvalid(() => principalBatchDigest([{ principal: "did:web:example.com", rootSha256: HEAD }]));
});

void test("93 equivocation evidence: side order is stable and equal hashes refuse", () => {
  const a = { prev: HEAD, lineSha256: OTHER };
  const b = { prev: OTHER, lineSha256: HEAD };
  const evidence = buildEquivocationEvidence({ seq: 7, a, b });
  assert.deepEqual(evidence, buildEquivocationEvidence({ seq: 7, a: b, b: a }));
  assert.equal(evidence.a.lineSha256, HEAD, "sides order by lineSha256 ascending");
  assert.equal(equivocationDigest(evidence), equivocationDigest(buildEquivocationEvidence({ seq: 7, a: b, b: a })));
  schemaInvalid(() => buildEquivocationEvidence({ seq: 7, a, b: { prev: OTHER, lineSha256: OTHER } }));
  schemaInvalid(() => buildEquivocationEvidence({ seq: 0, a, b }));
});

void test("93 verify mapping: every cadence kind verifies against its record root, audit does not", () => {
  const digests: Record<string, string> = {
    heartbeat: heartbeatDigest({ seq: 1, headSha256: HEAD, pseudonym: PSEUDONYM }),
    "head-pin": headPinDigest({ seq: 1, hash: HEAD }),
    doctor: doctorDigest([{ id: "anchor", status: "pass", detail: "ok" }]),
    "host-boot": hostBootHeadDigest(HEAD),
    "binary-digests": binaryDigestsDigest([{ name: "podman", sha256: HEAD }]),
    rollback: rollbackReceiptDigest({ planDigest: HEAD, done: [], blockedAt: null, pending: [] }),
    "principal-batch": principalBatchDigest([{ principal: DID_A, rootSha256: HEAD }]),
    equivocation: equivocationDigest(buildEquivocationEvidence({ seq: 1, a: { prev: HEAD, lineSha256: OTHER }, b: { prev: OTHER, lineSha256: HEAD } })),
  };
  for (const kind of ANCHOR_JOB_KINDS) {
    if (kind === "audit" || kind === "metrics") {
      continue;
    }
    const digest = digests[kind];
    assert.ok(digest, kind);
    assert.equal(verifyAnchorDigest(kind, digest, { rootSha256: digest }), true, kind);
    assert.equal(verifyAnchorDigest(kind, OTHER, { rootSha256: digest }), false, kind);
  }
  assert.equal(verifyAnchorDigest("audit", HEAD, { rootSha256: HEAD }), false);
  assert.equal(verifyAnchorDigest("heartbeat", "nope", { rootSha256: HEAD }), false);
  assert.equal(verifyAnchorDigest("heartbeat", HEAD, { rootSha256: "nope" }), false);
});

void test("93 queue: cadence enqueue is idempotent, supersedes same-kind only, and stays pending without a publisher", (t) => {
  const stateDir = makeStateDir(t);
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID });
  const first = heartbeatDigest({ seq: 1, headSha256: HEAD, pseudonym: PSEUDONYM });
  const second = heartbeatDigest({ seq: 2, headSha256: OTHER, pseudonym: PSEUDONYM });
  assert.equal(ledger.enqueueAnchorDigest({ kind: "heartbeat", digestSha256: first, pseudonym: PSEUDONYM }), receiptIdForCadenceAnchor(SID, "heartbeat", first));
  assert.equal(ledger.enqueueAnchorDigest({ kind: "heartbeat", digestSha256: first, pseudonym: PSEUDONYM }), receiptIdForCadenceAnchor(SID, "heartbeat", first));
  assert.equal(anchorJobsOfKind(stateDir, SID, "heartbeat").length, 1, "same digest twice is one job");
  // A malformed enqueue is contained and writes nothing.
  assert.equal(ledger.enqueueAnchorDigest({ kind: "heartbeat", digestSha256: "nope", pseudonym: PSEUDONYM }), undefined);
  assert.equal(ledger.enqueueAnchorDigest({ kind: "metrics", digestSha256: first, pseudonym: SID }), undefined);

  assert.ok(ledger.enqueueAnchorDigest({ kind: "heartbeat", digestSha256: second, pseudonym: PSEUDONYM }));
  const heartbeats = anchorJobsOfKind(stateDir, SID, "heartbeat");
  assert.equal(heartbeats.length, 2);
  assert.equal(heartbeats.filter((job) => job.state === "pending").length, 1);
  assert.equal(heartbeats.find((job) => job.record.rootSha256 === second)?.state, "pending");

  // An audit job created afterwards supersedes older audit jobs only: the cadence
  // job stays pending.
  writeOkPair(stateDir);
  ledger.syncNow();
  const cadence = anchorJobsOfKind(stateDir, SID, "heartbeat");
  assert.equal(cadence.find((job) => job.record.rootSha256 === second)?.state, "pending");
  assert.equal(anchorJobsOfKind(stateDir, SID, "audit").filter((job) => job.state === "pending").length, 1);
});

void test("93 queue: a superseded cadence digest revives as pending when the same digest recurs; anchored stays anchored", async (t) => {
  const stateDir = makeStateDir(t);
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID });
  const first = heartbeatDigest({ seq: 1, headSha256: HEAD, pseudonym: PSEUDONYM });
  const second = heartbeatDigest({ seq: 2, headSha256: OTHER, pseudonym: PSEUDONYM });
  const firstReceipt = receiptIdForCadenceAnchor(SID, "heartbeat", first);
  assert.equal(ledger.enqueueAnchorDigest({ kind: "heartbeat", digestSha256: first, pseudonym: PSEUDONYM }), firstReceipt);
  assert.ok(ledger.enqueueAnchorDigest({ kind: "heartbeat", digestSha256: second, pseudonym: PSEUDONYM }));
  assert.equal(anchorJobsOfKind(stateDir, SID, "heartbeat").find((job) => job.receiptId === firstReceipt)?.state, "superseded");

  // Recurrence of the superseded digest revives the same deterministic receipt
  // as a fresh pending job (no second job row) and supersedes the pending kind.
  assert.equal(ledger.enqueueAnchorDigest({ kind: "heartbeat", digestSha256: first, pseudonym: PSEUDONYM }), firstReceipt);
  const heartbeats = anchorJobsOfKind(stateDir, SID, "heartbeat");
  assert.equal(heartbeats.length, 2, "revival reuses the deterministic receipt id");
  const revived = heartbeats.find((job) => job.receiptId === firstReceipt);
  assert.ok(revived);
  assert.equal(revived.state, "pending");
  assert.equal(revived.attempts, 0);
  assert.equal(revived.supersededBy, undefined);
  assert.equal(heartbeats.filter((job) => job.state === "pending").length, 1);
  assert.equal(heartbeats.find((job) => job.state === "pending")?.record.rootSha256, first);
  // A recurrence while pending is idempotent again.
  assert.equal(ledger.enqueueAnchorDigest({ kind: "heartbeat", digestSha256: first, pseudonym: PSEUDONYM }), firstReceipt);
  assert.equal(anchorJobsOfKind(stateDir, SID, "heartbeat").length, 2);

  // Anchored is terminal-published, not terminal-unpublished: recurrence of an
  // anchored digest neither revives nor re-publishes it.
  const anchoredDir = makeStateDir(t);
  let calls = 0;
  const publishing = new CheckpointLedger({
    stateDir: anchoredDir,
    sessionId: SID,
    publisher: () => {
      calls += 1;
      return Promise.resolve({ signature: "sig-1" });
    },
  });
  const digest = headPinDigest({ seq: 9, hash: HEAD });
  publishing.enqueueAnchorDigest({ kind: "head-pin", digestSha256: digest, pseudonym: PSEUDONYM });
  await publishing.processAnchorsNow();
  assert.equal(calls, 1);
  assert.equal(anchorJobsOfKind(anchoredDir, SID, "head-pin")[0]?.state, "anchored");
  publishing.enqueueAnchorDigest({ kind: "head-pin", digestSha256: digest, pseudonym: PSEUDONYM });
  await publishing.processAnchorsNow();
  assert.equal(calls, 1, "an anchored recurrence never re-publishes");
  const headPins = anchorJobsOfKind(anchoredDir, SID, "head-pin");
  assert.equal(headPins.length, 1);
  assert.equal(headPins[0]?.state, "anchored");
});

void test("93 queue privacy: cadence records are v3 memos within the byte bound and carry no session id", (t) => {
  const stateDir = makeStateDir(t);
  const ledger = new CheckpointLedger({ stateDir, sessionId: SID });
  const digest = headPinDigest({ seq: 9, hash: HEAD });
  ledger.enqueueAnchorDigest({ kind: "head-pin", digestSha256: digest, pseudonym: PSEUDONYM });
  const jobs = anchorJobsOfKind(stateDir, SID, "head-pin");
  assert.equal(jobs.length, 1);
  const record = jobs[0]?.record;
  assert.ok(record);
  assert.equal(record.version, 3);
  const memo = encodeMemo(record);
  assert.ok(Buffer.byteLength(memo, "utf8") <= MEMO_MAX_BYTES);
  assert.equal(memo.includes(SID), false);
  assert.equal(memo.includes("doc.txt"), false);
  const queueText = readFileSync(join(stateDir, "ledger", `${SID}.anchors.jsonl`), "utf8");
  assert.equal(queueText.includes(`"sessionId":"${SID}"`), false);
});
