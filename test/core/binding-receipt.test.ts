import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BINDING_RECEIPT_CONTRACT_ID,
  BINDING_RECEIPT_DEFAULT_TTL_SECONDS,
  BINDING_RECEIPT_MAX_TTL_SECONDS,
  BINDING_RECEIPT_MIN_TTL_SECONDS,
  BINDING_RECEIPT_PURPOSE,
  BINDING_RECEIPT_VERSION,
  bindingChecksDigest,
  bindingReceiptDigest,
  isBindingReceipt,
  issueBindingReceipt,
  verifyBindingReceipt,
  type BindingCheck,
  type BindingReceipt,
} from "../../src/core/binding-receipt.js";

const ISSUED = new Date("2026-12-18T00:00:00.000Z");
const CHECKS: readonly BindingCheck[] = [
  { id: "daemon-session-active", outcome: "pass" },
  { id: "designated-broker-live", outcome: "pass" },
];

function issue(overrides: Partial<Parameters<typeof issueBindingReceipt>[0]> = {}): BindingReceipt {
  return issueBindingReceipt({
    workspace: "/root/src/repos/agent-realm",
    sessionId: "pc12306457de6",
    host: "muse-ssh",
    checks: CHECKS,
    issuedAt: ISSUED,
    ...overrides,
  });
}

function present(
  receipt: unknown,
  overrides: Partial<Parameters<typeof verifyBindingReceipt>[1]> = {},
) {
  return verifyBindingReceipt(receipt, {
    workspace: "/root/src/repos/agent-realm",
    sessionId: "pc12306457de6",
    now: new Date(ISSUED.getTime() + 60_000),
    bindingLive: true,
    ...overrides,
  });
}

void test("the contract ids are the published literals (SPE-51387)", () => {
  assert.equal(BINDING_RECEIPT_CONTRACT_ID, "realm-binding-receipt");
  assert.equal(BINDING_RECEIPT_VERSION, "1.0");
  assert.equal(BINDING_RECEIPT_PURPOSE, "phase-start");
  assert.equal(BINDING_RECEIPT_DEFAULT_TTL_SECONDS, 900);
  assert.equal(BINDING_RECEIPT_MIN_TTL_SECONDS, 30);
  assert.equal(BINDING_RECEIPT_MAX_TTL_SECONDS, 3600);
});

void test("issuance stamps the window from the ttl and freezes the receipt (SPE-51387)", () => {
  const receipt = issue();
  assert.equal(receipt.issuedAt, "2026-12-18T00:00:00.000Z");
  assert.equal(receipt.expiresAt, "2026-12-18T00:15:00.000Z");
  assert.equal(receipt.ttlSeconds, BINDING_RECEIPT_DEFAULT_TTL_SECONDS);
  assert.ok(Object.isFrozen(receipt));
  assert.ok(Object.isFrozen(receipt.checks));
  assert.ok(receipt.checks.every((check) => Object.isFrozen(check)));
  assert.ok(isBindingReceipt(receipt));
});

void test("the digest recomputes over the body and the checks digest over the check set (SPE-51387)", () => {
  const receipt = issue();
  assert.equal(bindingReceiptDigest(receipt), receipt.digest);
  assert.equal(bindingChecksDigest(receipt.checks), receipt.checksDigest);
  // Determinism: the same facts issue the same receipt, byte for byte.
  assert.deepEqual(issue(), receipt);
});

void test("issuance refuses a failed check: a failed evaluation issues no credential (SPE-51387)", () => {
  assert.throws(
    () => issue({ checks: [{ id: "daemon-session-active", outcome: "fail" }] }),
    /issued only on a pass/,
  );
  assert.throws(() => issue({ checks: [] }), /check set/);
});

void test("issuance refuses a ttl outside the published bounds (SPE-51387)", () => {
  assert.throws(() => issue({ ttlSeconds: BINDING_RECEIPT_MIN_TTL_SECONDS - 1 }), /ttl/);
  assert.throws(() => issue({ ttlSeconds: BINDING_RECEIPT_MAX_TTL_SECONDS + 1 }), /ttl/);
  assert.equal(issue({ ttlSeconds: BINDING_RECEIPT_MIN_TTL_SECONDS }).ttlSeconds, 30);
  assert.equal(issue({ ttlSeconds: BINDING_RECEIPT_MAX_TTL_SECONDS }).ttlSeconds, 3600);
});

void test("issuance refuses a malformed binding identity (SPE-51387)", () => {
  assert.throws(() => issue({ workspace: "relative/path" }), /workspace/);
  assert.throws(() => issue({ workspace: "/root/../etc" }), /workspace/);
  assert.throws(() => issue({ sessionId: "not a session" }), /session id/);
  assert.throws(() => issue({ host: "Muse_SSH" }), /supported host/);
  assert.throws(() => issue({ host: "omp" }), /supported host/);
});

void test("a valid receipt presented inside its window over a live binding is accepted (SPE-51387)", () => {
  const verdict = present(issue());
  assert.deepEqual(verdict, {
    accepted: true,
    contractId: "realm-binding-receipt",
    contractVersion: "1.0",
    reason: "accepted",
  });
  assert.ok(Object.isFrozen(verdict));
});

void test("an expired receipt is refused at the seam (SPE-51387)", () => {
  const receipt = issue({ ttlSeconds: 30 });
  const verdict = present(receipt, { now: new Date(ISSUED.getTime() + 30_000) });
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.reason, "expired");
});

void test("a receipt presented before its issuance is refused as not yet valid (SPE-51387)", () => {
  const verdict = present(issue(), { now: new Date(ISSUED.getTime() - 1) });
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.reason, "not-yet-valid");
});

void test("a tampered receipt is refused as a digest mismatch (SPE-51387)", () => {
  const receipt = issue();
  const tamperedBody = { ...receipt, host: "muse-code" };
  assert.equal(present(tamperedBody).reason, "digest-mismatch");
  const tamperedChecks = {
    ...receipt,
    checks: [{ id: "daemon-session-active", outcome: "pass" }],
  };
  assert.equal(present(tamperedChecks).reason, "digest-mismatch");
  const tamperedDigest = { ...receipt, digest: "0".repeat(64) };
  assert.equal(present(tamperedDigest).reason, "digest-mismatch");
});

void test("a receipt for another workspace or a rotated session is refused as a binding mismatch (SPE-51387)", () => {
  const receipt = issue();
  assert.equal(present(receipt, { workspace: "/root/src/repos/agent-swarm" }).reason, "binding-mismatch");
  assert.equal(present(receipt, { sessionId: "p000000000000" }).reason, "binding-mismatch");
});

void test("an unexpired receipt over a dead binding is refused: no live binding, no phase start (SPE-51387)", () => {
  const verdict = present(issue(), { bindingLive: false });
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.reason, "binding-not-live");
});

void test("malformed presentations are refused as malformed, never accepted (SPE-51387)", () => {
  const receipt = issue();
  for (const bad of [
    undefined,
    null,
    "receipt",
    [],
    {},
    { ...receipt, contractVersion: "2.0" },
    { ...receipt, purpose: "anything" },
    { ...receipt, extra: true },
    { ...receipt, ttlSeconds: 60 },
    { ...receipt, digest: "not-a-digest" },
  ]) {
    assert.equal(present(bad).reason, "malformed", JSON.stringify(bad));
  }
});

void test("a forged fail-check receipt with recomputed digests is malformed, not accepted (F-1)", () => {
  const receipt = issue();
  const forgedChecks: readonly BindingCheck[] = [
    { id: "daemon-session-active", outcome: "fail" },
    { id: "designated-broker-live", outcome: "pass" },
  ];
  const checksDigest = bindingChecksDigest(forgedChecks);
  const body = { ...receipt, checks: forgedChecks, checksDigest, digest: "" };
  const forged = { ...body, digest: bindingReceiptDigest(body) };
  assert.equal(isBindingReceipt(forged), false);
  assert.equal(present(forged).accepted, false);
  assert.equal(present(forged).reason, "malformed");
});

void test("a forged receipt for another host with recomputed digests is a binding mismatch (F-1)", () => {
  const receipt = issue();
  const body = { ...receipt, host: "evil-host", digest: "" };
  const forged = { ...body, digest: bindingReceiptDigest(body) };
  assert.equal(present(forged).accepted, false);
  assert.equal(present(forged).reason, "binding-mismatch");
});

void test("a forged receipt with an arbitrary all-pass check set is a binding mismatch (F-2)", () => {
  const receipt = issue();
  const forgedChecks: readonly BindingCheck[] = [{ id: "dummy-check", outcome: "pass" }];
  const forgedBody = { ...receipt, checks: forgedChecks, checksDigest: bindingChecksDigest(forgedChecks), digest: "" };
  const forged = { ...forgedBody, digest: bindingReceiptDigest(forgedBody) };
  assert.equal(present(forged).accepted, false);
  assert.equal(present(forged).reason, "binding-mismatch");
});

void test("refusal order: shape, then digest, then binding, then window, then liveness (SPE-51387)", () => {
  const receipt = issue({ ttlSeconds: 30 });
  // Expired AND tampered: the digest speaks first.
  assert.equal(
    present({ ...receipt, host: "muse-code" }, { now: new Date(ISSUED.getTime() + 60_000) }).reason,
    "digest-mismatch",
  );
  // Expired AND wrong seam: the binding speaks before the window.
  assert.equal(
    present(receipt, { workspace: "/elsewhere", now: new Date(ISSUED.getTime() + 60_000) }).reason,
    "binding-mismatch",
  );
  // Expired AND dead binding: the window speaks before liveness.
  assert.equal(
    present(receipt, { now: new Date(ISSUED.getTime() + 60_000), bindingLive: false }).reason,
    "expired",
  );
});

void test("every shape-guard arm refuses its own malformed field (SPE-51387)", () => {
  const receipt = issue();
  for (const bad of [
    { ...receipt, workspace: "relative/path" },
    { ...receipt, sessionId: "not a session" },
    { ...receipt, host: "BAD HOST" },
    { ...receipt, issuedAt: "not-a-date" },
    { ...receipt, expiresAt: "not-a-date" },
    { ...receipt, ttlSeconds: 15 },
    { ...receipt, ttlSeconds: 90.5 },
    { ...receipt, ttlSeconds: "900" },
    { ...receipt, checks: ["daemon-session-active"] },
    { ...receipt, checks: [null] },
    { ...receipt, checks: [["daemon-session-active"]] },
    { ...receipt, checks: [{ id: "daemon-session-active" }] },
    { ...receipt, checks: [{ id: "daemon-session-active", outcome: "pass", extra: true }] },
  ]) {
    assert.equal(isBindingReceipt(bad), false, JSON.stringify(bad));
    assert.equal(present(bad).reason, "malformed", JSON.stringify(bad));
  }
});

void test("issuance refuses an invalid issuance date (SPE-51387)", () => {
  assert.throws(() => issue({ issuedAt: new Date(Number.NaN) }), /valid date/);
});

void test("the digest recompute tolerates an absent field via the canonical null arm (SPE-51387)", () => {
  const receipt = issue();
  const absent = { ...receipt, workspace: undefined as unknown as string };
  assert.equal(typeof bindingReceiptDigest(absent), "string");
});
