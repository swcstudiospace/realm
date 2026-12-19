import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CREW_CONTRACT_VERSION,
  crewHolderLabel,
  crewHolderPrefix,
  crewsPolicyOf,
  dissolvedRecord,
  handoffReceiptDigest,
  holderOf,
  isCrewId,
  isCrewRecord,
  isCrewRole,
  isHandoffReceipt,
  issueHandoffReceipt,
  newCrewRecord,
  nextMemberOf,
  recordHandoff,
  sharesHostPath,
  verifyHandoffReceipt,
  type CrewMember,
  type HandoffReceipt,
  type HandoffReceiptInput,
} from "../../src/core/crew-contract.js";
import { isLeaseHolder } from "../../src/core/lease-contract.js";

const CREW = "crew-0123456789ab";
const HANDOFF = "hnd-0123456789ab";
const DIGEST = "d".repeat(64);
const NOW = "2026-12-01T00:00:00.000Z";

const MEMBERS: readonly CrewMember[] = [
  { order: 0, role: "plan", sessionId: "p0000000000aa", workspaceRoot: "/work/plan" },
  { order: 1, role: "build", sessionId: "p0000000000bb", workspaceRoot: "/work/build" },
  { order: 2, role: "review", sessionId: "p0000000000cc", workspaceRoot: "/work/review" },
];

const INPUT: HandoffReceiptInput = {
  crewId: CREW,
  handoffId: HANDOFF,
  fromSessionId: "p0000000000aa",
  fromRole: "plan",
  toSessionId: "p0000000000bb",
  toRole: "build",
  snapshotCheckpointId: "bnd-0123456789abcdef01234567",
  snapshotNodeId: "n-1",
  snapshotDigest: DIGEST,
  fromToken: 1,
  toToken: 2,
  issuedAt: NOW,
};

function receipt(): HandoffReceipt {
  return issueHandoffReceipt(INPUT);
}

void test("E13: a handoff receipt carries the contract id and version and a digest that recomputes over its own body", () => {
  const issued = receipt();
  assert.equal(issued.contractId, "realm-loop-crew");
  assert.equal(issued.contractVersion, CREW_CONTRACT_VERSION);
  assert.equal(issued.digest, handoffReceiptDigest(issued));
  assert.match(issued.digest, /^[0-9a-f]{64}$/);
  assert.equal(isHandoffReceipt(issued), true);
  assert.deepEqual(verifyHandoffReceipt(issued), { accepted: true, contractId: "realm-loop-crew", contractVersion: CREW_CONTRACT_VERSION, reason: "accepted" });
});

void test("E13: the digest covers every field: changing any one of them is a digest mismatch", () => {
  const issued = receipt();
  const tampered: readonly Partial<HandoffReceipt>[] = [
    { toToken: 3 },
    { fromRole: "review" },
    { snapshotDigest: "e".repeat(64) },
    { toSessionId: "p0000000000cc" },
    { issuedAt: "2026-12-01T00:00:01.000Z" },
    { snapshotCheckpointId: "bnd-aaaaaaaaaaaaaaaaaaaaaaaa" },
    { handoffId: "hnd-aaaaaaaaaaaa" },
  ];
  for (const change of tampered) {
    const verdict = verifyHandoffReceipt({ ...issued, ...change });
    assert.equal(verdict.accepted, false, JSON.stringify(change));
    assert.equal(verdict.reason, "digest-mismatch", JSON.stringify(change));
  }
});

void test("E13: a receipt that is not well formed is malformed, not a digest mismatch", () => {
  const issued = receipt();
  const base: Record<string, unknown> = { ...issued };
  const malformed: readonly unknown[] = [
    null,
    "receipt",
    [],
    { ...base, extra: 1 },
    Object.fromEntries(Object.entries(base).filter(([key]) => key !== "snapshotDigest")),
    { ...base, contractVersion: "2.0" },
    { ...base, contractId: "realm-session-lease" },
    { ...base, crewId: "crew-nothex" },
    { ...base, handoffId: "hnd-1" },
    { ...base, toSessionId: base["fromSessionId"] },
    { ...base, toToken: 1 },
    { ...base, toToken: 0 },
    { ...base, fromToken: 1.5 },
    { ...base, issuedAt: "yesterday" },
    { ...base, digest: "short" },
    { ...base, fromRole: "has space" },
  ];
  for (const value of malformed) {
    assert.equal(verifyHandoffReceipt(value).reason, "malformed", JSON.stringify(value));
  }
});

void test("E13: a verifier that knows the crew or the handoff refuses a receipt that names another", () => {
  const issued = receipt();
  assert.equal(verifyHandoffReceipt(issued, { crewId: CREW, handoffId: HANDOFF }).accepted, true);
  assert.equal(verifyHandoffReceipt(issued, { crewId: "crew-aaaaaaaaaaaa" }).reason, "crew-mismatch");
  assert.equal(verifyHandoffReceipt(issued, { handoffId: "hnd-aaaaaaaaaaaa" }).reason, "handoff-mismatch");
});

void test("E13: issuing a receipt from an input that is not a handoff throws instead of issuing", () => {
  assert.throws(() => issueHandoffReceipt({ ...INPUT, toToken: 1 }));
  assert.throws(() => issueHandoffReceipt({ ...INPUT, snapshotDigest: "nope" }));
});

void test("E13: a holder label is a lease holder label of one crew, and the prefix names exactly that crew's labels", () => {
  const label = crewHolderLabel(CREW, "build");
  assert.equal(isLeaseHolder(label), true);
  assert.equal(label.startsWith(crewHolderPrefix(CREW)), true);
  assert.equal(crewHolderLabel("crew-aaaaaaaaaaaa", "build").startsWith(crewHolderPrefix(CREW)), false);
  assert.equal(isCrewId(CREW), true);
  assert.equal(isCrewId("crew-0123"), false);
  assert.equal(isCrewRole("build_2"), true);
  assert.equal(isCrewRole("a".repeat(33)), false);
  assert.equal(isCrewRole(""), false);
});

void test("E13: two host paths share when they are equal or one is inside the other, and not when they only share a name prefix", () => {
  assert.equal(sharesHostPath("/work/a", "/work/a"), true);
  assert.equal(sharesHostPath("/work/a", "/work/a/b"), true);
  assert.equal(sharesHostPath("/work/a/b", "/work/a"), true);
  assert.equal(sharesHostPath("/work/a", "/work/ab"), false);
  assert.equal(sharesHostPath("/work/a", "/work/b"), false);
});

void test("E13: a crews policy that names nothing is off, and one that is present is returned as it is", () => {
  assert.deepEqual(crewsPolicyOf({} as never), { enabled: false, maxMembers: 3 });
  assert.deepEqual(crewsPolicyOf({ crews: { enabled: true, maxMembers: 5 } } as never), { enabled: true, maxMembers: 5 });
});

void test("E13: the pure transitions: a new crew is held by the first member, a handoff moves the holder and the fence, a dissolve keeps the history", () => {
  const created = newCrewRecord({ crewId: CREW, createdAt: NOW, members: MEMBERS, firstToken: 1 });
  assert.equal(isCrewRecord(created), true);
  assert.equal(holderOf(created).role, "plan");
  assert.equal(nextMemberOf(created)?.role, "build");
  assert.equal(created.fence, 1);
  const moved = recordHandoff(created, receipt());
  assert.equal(isCrewRecord(moved), true);
  assert.equal(holderOf(moved).role, "build");
  assert.equal(moved.fence, 2);
  assert.equal(moved.handoffs.length, 1);
  const last = recordHandoff(moved, issueHandoffReceipt({ ...INPUT, handoffId: "hnd-bbbbbbbbbbbb", fromSessionId: "p0000000000bb", fromRole: "build", toSessionId: "p0000000000cc", toRole: "review", fromToken: 2, toToken: 5 }));
  assert.equal(nextMemberOf(last), undefined, "the last member has nobody to hand off to");
  const dissolved = dissolvedRecord(last, "2026-12-02T00:00:00.000Z");
  assert.equal(isCrewRecord(dissolved), true);
  assert.equal(dissolved.status, "dissolved");
  assert.equal(dissolved.handoffs.length, 2);
  assert.equal(isCrewRecord({ ...created, dissolvedAt: NOW }), false, "dissolvedAt belongs only to a dissolved crew");
  assert.equal(isCrewRecord({ ...dissolved, dissolvedAt: undefined }), false);
});

void test("E13: a persisted record that breaks a rule is not a record", () => {
  const good = newCrewRecord({ crewId: CREW, createdAt: NOW, members: MEMBERS, firstToken: 1 });
  const withHandoff = recordHandoff(good, receipt());
  const broken: readonly [string, unknown][] = [
    ["a single member", { ...good, members: MEMBERS.slice(0, 1) }],
    ["a holder outside the members", { ...good, holder: 3 }],
    ["a negative holder", { ...good, holder: -1 }],
    ["a members list out of order", { ...good, members: [MEMBERS[1], MEMBERS[0]] }],
    ["a duplicate role", { ...good, members: [MEMBERS[0], { ...MEMBERS[1], role: "plan" }, MEMBERS[2]] }],
    ["a duplicate session", { ...good, members: [MEMBERS[0], { ...MEMBERS[1], sessionId: "p0000000000aa" }, MEMBERS[2]] }],
    ["two members sharing a host path", { ...good, members: [MEMBERS[0], { ...MEMBERS[1], workspaceRoot: "/work/plan/inner" }, MEMBERS[2]] }],
    ["a relative workspace root", { ...good, members: [MEMBERS[0], { ...MEMBERS[1], workspaceRoot: "work/build" }, MEMBERS[2]] }],
    ["a fence below a token of the history", { ...withHandoff, fence: 1 }],
    ["a receipt of another crew", { ...withHandoff, crewId: "crew-aaaaaaaaaaaa" }],
    ["a tampered receipt", { ...withHandoff, handoffs: [{ ...receipt(), toToken: 7 }] }],
    ["an unknown key", { ...good, extra: true }],
    ["another schema", { ...good, schema: 2 }],
    ["another version", { ...good, contractVersion: "2.0" }],
    ["an unknown status", { ...good, status: "paused" }],
  ];
  for (const [name, value] of broken) {
    assert.equal(isCrewRecord(value), false, name);
  }
});
