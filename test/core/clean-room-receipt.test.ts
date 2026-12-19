import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CLEAN_ROOM_ISOLATION,
  deriveCleanRoomIsolation,
  issueCleanRoomReceipt,
  verifyCleanRoomReceipt,
  type CleanRoomReceipt,
} from "../../src/core/clean-room-receipt.js";
import { RealmError } from "../../src/core/errors.js";

const STARTED = new Date("2026-12-19T10:00:00.000Z");
const FINISHED = new Date("2026-12-19T10:00:02.500Z");
const DIGEST = "a".repeat(64);
const COMMIT = "b".repeat(40);

type CleanRoomReceiptFacts = Parameters<typeof issueCleanRoomReceipt>[0];

function facts(overrides: Partial<CleanRoomReceiptFacts> = {}): CleanRoomReceiptFacts {
  return {
    workspaceSessionId: "pc12306457de6",
    roomId: "c0123456789ab",
    source: { kind: "checkpoint", id: "cp-1", digest: DIGEST },
    isolation: CLEAN_ROOM_ISOLATION,
    argv: ["npm", "test"],
    outcome: "exited",
    exitCode: 0,
    stdout: "ok\n",
    stderr: "",
    outputTruncated: false,
    durationMs: 2500,
    startedAt: STARTED,
    finishedAt: FINISHED,
    ...overrides,
  };
}

function tampered(receipt: CleanRoomReceipt, change: Record<string, unknown>): unknown {
  return { ...receipt, ...change };
}

void test("E14: the contract ids and the isolation are the published literals", () => {
  const receipt = issueCleanRoomReceipt(facts());
  assert.equal(receipt.contractId, "realm-clean-room-receipt");
  assert.equal(receipt.contractVersion, "1.1");
  assert.deepEqual(CLEAN_ROOM_ISOLATION, { egress: "denied", gitCredentials: "off", hostSecrets: "none" });
  assert.ok(Object.isFrozen(CLEAN_ROOM_ISOLATION));
});

void test("E14: an issued receipt is frozen, names the command and the output by digest only, and verifies", () => {
  const receipt = issueCleanRoomReceipt(facts({ stdout: "secret-looking output\n", argv: ["deploy", "--token", "s3cr3t"] }));
  assert.ok(Object.isFrozen(receipt));
  assert.equal(receipt.commandArgs, 3);
  const sameCommand = issueCleanRoomReceipt(facts({ argv: ["deploy", "--token", "s3cr3t"] }));
  const otherCommand = issueCleanRoomReceipt(facts({ argv: ["deploy", "--token", "other"] }));
  assert.equal(receipt.commandDigest, sameCommand.commandDigest, "the same argv is the same digest");
  assert.notEqual(receipt.commandDigest, otherCommand.commandDigest, "a different argv is a different digest");
  assert.match(receipt.outputDigest, /^[0-9a-f]{64}$/);
  assert.notEqual(receipt.outputDigest, issueCleanRoomReceipt(facts({ stdout: "secret-looking output\n", stderr: "x" })).outputDigest, "stderr is in the digest too");
  assert.equal(receipt.outputBytes, Buffer.byteLength("secret-looking output\n"));
  const text = JSON.stringify(receipt);
  assert.ok(!text.includes("s3cr3t"), "no argv text in the receipt");
  assert.ok(!text.includes("secret-looking"), "no output text in the receipt");
  assert.equal(receipt.startedAt, "2026-12-19T10:00:00.000Z");
  assert.equal(receipt.finishedAt, "2026-12-19T10:00:02.500Z");
  assert.equal(receipt.tornDown, true);
  assert.deepEqual(verifyCleanRoomReceipt(receipt), {
    valid: true,
    contractId: "realm-clean-room-receipt",
    contractVersion: "1.1",
    reason: "valid",
  });
  // The digest survives a JSON round trip, the way a receipt travels.
  assert.equal(verifyCleanRoomReceipt(JSON.parse(JSON.stringify(receipt))).valid, true);
});

void test("E14: the digest is canonical: key order does not matter, any changed field fails it", () => {
  const receipt = issueCleanRoomReceipt(facts());
  const shuffled = Object.fromEntries(Object.entries(receipt).reverse());
  assert.equal(verifyCleanRoomReceipt(shuffled).valid, true);
  assert.match(receipt.digest, /^[0-9a-f]{64}$/);
  assert.equal(issueCleanRoomReceipt(facts()).digest, receipt.digest, "the digest is a function of the facts alone");
  const changes: ReadonlyArray<Record<string, unknown>> = [
    { exitCode: 1 },
    { workspaceSessionId: "pother" },
    { roomId: "cother" },
    { commandDigest: "b".repeat(64) },
    { outputDigest: "c".repeat(64) },
    { outputBytes: 0 },
    { outputTruncated: true },
    { durationMs: 1 },
    { startedAt: "2026-12-19T09:59:00.000Z" },
    { source: { kind: "checkpoint", id: "cp-2", digest: DIGEST } },
  ];
  for (const change of changes) {
    assert.equal(verifyCleanRoomReceipt(tampered(receipt, change)).reason, "digest-mismatch", JSON.stringify(change));
  }
});

void test("E14: a timeout receipt carries a null exit code, and the facts must be consistent", () => {
  const timeout = issueCleanRoomReceipt(facts({ outcome: "timeout", exitCode: null }));
  assert.equal(timeout.exitCode, null);
  assert.equal(verifyCleanRoomReceipt(timeout).valid, true);
  assert.throws(() => issueCleanRoomReceipt(facts({ outcome: "timeout", exitCode: 0 })), RealmError);
  assert.throws(() => issueCleanRoomReceipt(facts({ outcome: "exited", exitCode: null })), RealmError);
  assert.throws(() => issueCleanRoomReceipt(facts({ durationMs: -1 })), RealmError);
  assert.throws(() => issueCleanRoomReceipt(facts({ finishedAt: new Date(STARTED.getTime() - 1) })), RealmError);
  assert.throws(() => issueCleanRoomReceipt(facts({ argv: [] })), RealmError);
});

void test("E14: a git ref source is bound the same way, and a malformed ref or id is refused", () => {
  const receipt = issueCleanRoomReceipt(facts({ source: { kind: "ref", ref: "release/1.2", commit: COMMIT, digest: DIGEST } }));
  assert.equal(verifyCleanRoomReceipt(receipt).valid, true);
  for (const ref of ["-x", "a..b", "", "a b", "/abs"]) {
    assert.throws(() => issueCleanRoomReceipt(facts({ source: { kind: "ref", ref, commit: COMMIT, digest: DIGEST } })), RealmError, ref);
  }
  for (const commit of ["", "main", "B".repeat(40), "b".repeat(39)]) {
    assert.throws(() => issueCleanRoomReceipt(facts({ source: { kind: "ref", ref: "main", commit, digest: DIGEST } })), RealmError, commit);
  }
  // A moved ref is another commit and so another digest: the receipt is tied to the commit, not to the ref text.
  const moved = issueCleanRoomReceipt(facts({ source: { kind: "ref", ref: "release/1.2", commit: "c".repeat(40), digest: DIGEST } }));
  assert.notEqual(moved.digest, receipt.digest);
  assert.throws(() => issueCleanRoomReceipt(facts({ source: { kind: "checkpoint", id: "../x", digest: DIGEST } })), RealmError);
});

void test("E14: a receipt that names another isolation, is not torn down, or has extra or missing members is malformed", () => {
  const receipt = issueCleanRoomReceipt(facts());
  const malformed: readonly unknown[] = [
    tampered(receipt, { isolation: { egress: "allowed", gitCredentials: "off", hostSecrets: "none" } }),
    tampered(receipt, { isolation: { egress: "denied", gitCredentials: "on", hostSecrets: "none" } }),
    tampered(receipt, { isolation: { egress: "denied", gitCredentials: "off", hostSecrets: "mounted" } }),
    tampered(receipt, { tornDown: false }),
    tampered(receipt, { contractVersion: "2.0" }),
    tampered(receipt, { contractId: "realm-binding-receipt" }),
    tampered(receipt, { extra: 1 }),
    tampered(receipt, { outcome: "timeout" }),
    tampered(receipt, { digest: "short" }),
    tampered(receipt, { finishedAt: "2026-12-19T09:00:00.000Z" }),
    null,
    "receipt",
    [],
    {},
  ];
  for (const value of malformed) {
    assert.equal(verifyCleanRoomReceipt(value).reason, "malformed", JSON.stringify(value));
  }
  const withoutDigest = Object.fromEntries(Object.entries(receipt).filter(([key]) => key !== "digest"));
  assert.equal(verifyCleanRoomReceipt(withoutDigest).reason, "malformed");
});

void test("FF-K-2: the isolation is derived from the applied room facts, and any breach derives nothing", () => {
  const isolated = { egressRuleCount: 0, phaseEgressContract: false, gitCredentialsEnabled: false, brokersLive: false, credentialAllowCount: 0 };
  assert.deepEqual(deriveCleanRoomIsolation(isolated), CLEAN_ROOM_ISOLATION);
  const breaches = [
    { egressRuleCount: 1 },
    { phaseEgressContract: true },
    { gitCredentialsEnabled: true },
    { brokersLive: true },
    { credentialAllowCount: 1 },
  ];
  for (const breach of breaches) {
    assert.equal(deriveCleanRoomIsolation({ ...isolated, ...breach }), undefined, JSON.stringify(breach));
  }
});

void test("FF-K-4: the receipt records the ref-only gate and the comparison with the builder's claim", () => {
  const plain = issueCleanRoomReceipt(facts());
  assert.equal(plain.gate, false);
  assert.equal(plain.comparison, null);
  const gated = issueCleanRoomReceipt(facts({ gate: true }));
  assert.equal(gated.gate, true);
  assert.notEqual(gated.digest, plain.digest);
  const agreeing = issueCleanRoomReceipt(facts({ builder: { exitCode: 0 } }));
  assert.deepEqual(agreeing.comparison, { builderExitCode: 0, builderOutputDigest: null, exitCodeMatches: true, outputDigestMatches: null, matches: true });
  // The builder passed where the clean room failed: a contaminated tree.
  const contaminated = issueCleanRoomReceipt(facts({ exitCode: 1, builder: { exitCode: 0 } }));
  assert.equal(contaminated.comparison?.matches, false);
  assert.equal(contaminated.comparison?.exitCodeMatches, false);
  // The same exit code with another output is also a mismatch once the builder names its output digest.
  const other = issueCleanRoomReceipt(facts({ builder: { exitCode: 0, outputDigest: DIGEST } }));
  assert.equal(other.comparison?.exitCodeMatches, true);
  assert.equal(other.comparison?.outputDigestMatches, false);
  assert.equal(other.comparison?.matches, false);
  const same = issueCleanRoomReceipt(facts({ builder: { exitCode: 0, outputDigest: plain.outputDigest } }));
  assert.equal(same.comparison?.matches, true);
  const timedOut = issueCleanRoomReceipt(facts({ outcome: "timeout", exitCode: null, builder: { exitCode: 0 } }));
  assert.equal(timedOut.comparison?.matches, false);
  for (const receipt of [gated, agreeing, contaminated, other, same, timedOut]) {
    assert.equal(verifyCleanRoomReceipt(receipt).valid, true);
  }
  // A comparison that claims a match its own members contradict is malformed, whatever its digest says.
  assert.equal(verifyCleanRoomReceipt({ ...contaminated, comparison: { ...contaminated.comparison, matches: true } }).reason, "malformed");
});
