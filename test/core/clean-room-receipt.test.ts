import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CLEAN_ROOM_ISOLATION,
  issueCleanRoomReceipt,
  verifyCleanRoomReceipt,
  type CleanRoomReceipt,
} from "../../src/core/clean-room-receipt.js";
import { RealmError } from "../../src/core/errors.js";

const STARTED = new Date("2026-12-19T10:00:00.000Z");
const FINISHED = new Date("2026-12-19T10:00:02.500Z");
const DIGEST = "a".repeat(64);

type CleanRoomReceiptFacts = Parameters<typeof issueCleanRoomReceipt>[0];

function facts(overrides: Partial<CleanRoomReceiptFacts> = {}): CleanRoomReceiptFacts {
  return {
    workspaceSessionId: "pc12306457de6",
    roomId: "c0123456789ab",
    source: { kind: "checkpoint", id: "cp-1", digest: DIGEST },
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
  assert.equal(receipt.contractVersion, "1.0");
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
    contractVersion: "1.0",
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
  const receipt = issueCleanRoomReceipt(facts({ source: { kind: "ref", ref: "release/1.2", digest: DIGEST } }));
  assert.equal(verifyCleanRoomReceipt(receipt).valid, true);
  for (const ref of ["-x", "a..b", "", "a b", "/abs"]) {
    assert.throws(() => issueCleanRoomReceipt(facts({ source: { kind: "ref", ref, digest: DIGEST } })), RealmError, ref);
  }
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
