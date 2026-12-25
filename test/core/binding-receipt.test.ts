import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import {
  BINDING_RECEIPT_CONTRACT_ID,
  BINDING_RECEIPT_DEFAULT_SKEW_SECONDS,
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
  verifyBindingReceiptAtBoundary,
  type BindingCheck,
  type BindingReceipt,
} from "../../src/core/binding-receipt.js";
import { TEST_AUTHORITY, TEST_INSTANCE, TEST_SIGNER, TEST_SIGNER_HEX, newTestSigner, publicKeyHexOf } from "../support/receipt-keys.js";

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
    instance: TEST_INSTANCE,
    signer: TEST_SIGNER,
    ...overrides,
  });
}

// A receipt body changed by the holder of the trusted key: the digest is recomputed and the new digest signed, so only the
// contract's other rules (host, check set, binding, instance, window) can refuse it.
function resigned(base: BindingReceipt, changes: Partial<BindingReceipt>): BindingReceipt {
  const body: BindingReceipt = { ...base, ...changes, digest: "", signature: "" };
  const digest = bindingReceiptDigest(body);
  const signature = Buffer.from(TEST_SIGNER.sign(Buffer.from(`realm-binding-receipt-signature\n${digest}`, "utf8"))).toString("hex");
  return { ...body, digest, signature };
}

// A body changed by anyone: the digest is recomputed (it is an unkeyed sha256) but the signature is the original's.
function recomputed(base: BindingReceipt, changes: Partial<BindingReceipt>): BindingReceipt {
  const body: BindingReceipt = { ...base, ...changes, digest: "" };
  return { ...body, digest: bindingReceiptDigest(body) };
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
    authority: TEST_AUTHORITY,
    ...overrides,
  });
}

void test("the contract ids are the published literals (SPE-51387)", () => {
  assert.equal(BINDING_RECEIPT_CONTRACT_ID, "realm-binding-receipt");
  assert.equal(BINDING_RECEIPT_VERSION, "1.1");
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
  assert.throws(() => issue({ host: "Muse_SSH" }), /host id/);
});

void test("a receipt carries its own host's check set: another host is accepted unless the seam names a different one", () => {
  const checks: readonly BindingCheck[] = [
    { id: "daemon-session-active", outcome: "pass" },
    { id: "host-presence-live", outcome: "pass" },
  ];
  const receipt = issue({ host: "duet", checks });
  assert.equal(present(receipt).reason, "accepted");
  assert.equal(present(receipt, { host: "duet" }).reason, "accepted");
  assert.equal(present(receipt, { host: "muse-ssh" }).reason, "binding-mismatch");
  assert.equal(present(issue({ host: "duet" })).reason, "binding-mismatch", "muse-ssh checks do not bind another host");
});

void test("a valid receipt presented inside its window over a live binding is accepted (SPE-51387)", () => {
  const verdict = present(issue());
  assert.deepEqual(verdict, {
    accepted: true,
    contractId: "realm-binding-receipt",
    contractVersion: "1.1",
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

void test("a receipt for another host is a binding mismatch even when signed by the trusted key (F-1)", () => {
  const forged = resigned(issue(), { host: "evil-host" });
  assert.equal(present(forged).accepted, false);
  assert.equal(present(forged).reason, "binding-mismatch");
});

void test("a signed receipt with an arbitrary all-pass check set is a binding mismatch (F-2)", () => {
  const receipt = issue();
  const forgedChecks: readonly BindingCheck[] = [{ id: "dummy-check", outcome: "pass" }];
  const forged = resigned(receipt, { checks: forgedChecks, checksDigest: bindingChecksDigest(forgedChecks) });
  assert.equal(present(forged).accepted, false);
  assert.equal(present(forged).reason, "binding-mismatch");
});

void test("refusal order: shape, then digest, then signature, then binding, then instance, then window, then liveness (SPE-51387)", () => {
  const receipt = issue({ ttlSeconds: 30 });
  // Expired AND tampered: the digest speaks first.
  assert.equal(
    present({ ...receipt, host: "muse-code" }, { now: new Date(ISSUED.getTime() + 60_000) }).reason,
    "digest-mismatch",
  );
  // Expired AND unsigned: the signature speaks before the binding and the window.
  assert.equal(
    present(recomputed(receipt, { host: "muse-code" }), { now: new Date(ISSUED.getTime() + 60_000) }).reason,
    "unauthenticated",
  );
  // Expired AND a superseded instance: the instance speaks before the window.
  assert.equal(
    present(receipt, { now: new Date(ISSUED.getTime() + 60_000), authority: { ...TEST_AUTHORITY, instance: { epoch: "f".repeat(64), fencingCounter: 3 } } }).reason,
    "binding-superseded",
  );
  // Expired AND wrong seam: the binding speaks before the instance and the window.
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
    { ...receipt, epoch: "not-a-digest" },
    { ...receipt, fencingCounter: -1 },
    { ...receipt, fencingCounter: 1.5 },
    { ...receipt, signer: "abc" },
    { ...receipt, signature: "abc" },
    { ...receipt, workspace: "/root/src/repos/agent-realm/" },
    { ...receipt, workspace: "/root//agent-realm" },
    { ...receipt, workspace: "/root/./agent-realm" },
    { ...receipt, workspace: "/root/agent\nrealm" },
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

void test("a forgery with a recomputed digest and the right host, check set and binding is unauthenticated (FF-R-1)", () => {
  const receipt = issue();
  // Anyone who knows the workspace path can build this body and recompute its sha256; none can sign it.
  const forged = recomputed(receipt, { issuedAt: "2026-12-18T00:00:30.000Z", expiresAt: "2026-12-18T00:15:30.000Z" });
  assert.equal(isBindingReceipt(forged), true);
  assert.equal(present(forged).accepted, false);
  assert.equal(present(forged).reason, "unauthenticated");
});

void test("a receipt signed by another key, or naming another signer, is unauthenticated (FF-R-1)", () => {
  const other = newTestSigner();
  const foreign = issue({ signer: other });
  assert.equal(present(foreign).reason, "unauthenticated", "the signer is not the key the verifier trusts");
  const trustingOther = present(foreign, { authority: { ...TEST_AUTHORITY, signerPublicKey: publicKeyHexOf(other) } });
  assert.equal(trustingOther.accepted, true, "a verifier that trusts that key accepts its receipts");
  // Naming the other key does not move a signature: the signer is in the digest body, and a bad signature under the trusted
  // other key verifies nothing.
  assert.equal(present({ ...issue(), signer: publicKeyHexOf(other) }).reason, "digest-mismatch");
  const garbled = { ...foreign, signature: "0".repeat(128) };
  assert.equal(present(garbled, { authority: { ...TEST_AUTHORITY, signerPublicKey: publicKeyHexOf(other) } }).reason, "unauthenticated");
});

void test("a verifier that trusts no key refuses every receipt as unauthenticated (FF-R-1)", () => {
  const verdict = present(issue(), { authority: { signerPublicKey: undefined, instance: TEST_INSTANCE } });
  assert.equal(verdict.reason, "unauthenticated");
});

void test("a receipt of an earlier binding instance is superseded: down/up, a reap or a fence invalidates it (FF-R-2)", () => {
  const receipt = issue();
  const next = { signerPublicKey: TEST_SIGNER_HEX };
  assert.equal(present(receipt, { authority: { ...next, instance: { ...TEST_INSTANCE, epoch: "f".repeat(64) } } }).reason, "binding-superseded");
  assert.equal(
    present(receipt, { authority: { ...next, instance: { ...TEST_INSTANCE, fencingCounter: TEST_INSTANCE.fencingCounter + 1 } } }).reason,
    "binding-superseded",
  );
  assert.equal(present(receipt, { authority: { ...next, instance: undefined } }).reason, "binding-superseded", "an unreadable instance fails closed");
  assert.equal(present(receipt, { authority: { ...next, instance: TEST_INSTANCE } }).accepted, true);
});

void test("the instance is part of the digest: moving a receipt to another instance is a digest mismatch (FF-R-2)", () => {
  const receipt = issue();
  assert.equal(present({ ...receipt, epoch: "f".repeat(64) }).reason, "digest-mismatch");
  assert.equal(present({ ...receipt, fencingCounter: receipt.fencingCounter + 1 }).reason, "digest-mismatch");
});

void test("the window is widened by the stated leeway on both sides and by no more than the bound (FF-R-11)", () => {
  const receipt = issue({ ttlSeconds: 30 });
  const at = (offsetMs: number, skewSeconds?: number) =>
    present(receipt, { now: new Date(ISSUED.getTime() + offsetMs), ...(skewSeconds === undefined ? {} : { skewSeconds }) }).reason;
  assert.equal(at(-10_000), "not-yet-valid", "no leeway by default");
  assert.equal(at(-10_000, 10), "accepted", "a clock 10 s behind is inside a 10 s leeway");
  assert.equal(at(-10_001, 10), "not-yet-valid");
  assert.equal(at(30_000), "expired");
  assert.equal(at(30_000 + 9_999, 10), "accepted", "a clock 10 s ahead is inside a 10 s leeway");
  assert.equal(at(30_000 + 10_000, 10), "expired");
  // A leeway beyond the bound is clamped to it (300 s), and a negative or NaN one is no leeway.
  assert.equal(at(30_000 + 299_000, 100_000), "accepted");
  assert.equal(at(30_000 + 300_000, 100_000), "expired");
  assert.equal(at(30_000, -5), "expired");
  assert.equal(at(30_000, Number.NaN), "expired");
  assert.equal(BINDING_RECEIPT_DEFAULT_SKEW_SECONDS, 30);
});

void test("a receipt carries the canonical workspace only: a trailing slash or a dot segment cannot be issued (FF-R-9)", () => {
  for (const workspace of ["/root/ws/", "/root//ws", "/root/./ws", "/root/ws/..", "/", "/root/w\u0000s"]) {
    assert.throws(() => issue({ workspace }), /workspace/, workspace);
  }
});

void test("the boundary seam checks signature, binding and window but not the instance or liveness (FF-R-3)", () => {
  const receipt = issue();
  const boundary = (value: unknown, overrides: Partial<Parameters<typeof verifyBindingReceiptAtBoundary>[1]> = {}) =>
    verifyBindingReceiptAtBoundary(value, {
      workspace: "/root/src/repos/agent-realm",
      sessionId: "pc12306457de6",
      now: new Date(ISSUED.getTime() + 60_000),
      signerPublicKey: TEST_SIGNER_HEX,
      ...overrides,
    });
  assert.equal(boundary(receipt).accepted, true, "a stopped session has no instance and no live binding to compare");
  assert.equal(boundary(recomputed(receipt, { host: "muse-code" })).reason, "unauthenticated");
  assert.equal(boundary(resigned(receipt, { host: "muse-code" })).reason, "binding-mismatch");
  assert.equal(boundary(receipt, { sessionId: "p000000000000" }).reason, "binding-mismatch");
  assert.equal(boundary(receipt, { now: new Date(ISSUED.getTime() + 15 * 60_000) }).reason, "expired");
  assert.equal(boundary(receipt, { now: new Date(ISSUED.getTime() + 15 * 60_000 + 5_000), skewSeconds: 10 }).reason, "accepted");
  assert.equal(boundary(receipt, { signerPublicKey: undefined }).reason, "unauthenticated");
  assert.equal(boundary({ ...receipt, ttlSeconds: 60 }).reason, "malformed");
  assert.equal(boundary({ ...receipt, host: "muse-code" }).reason, "digest-mismatch");
});

void test("FF-R-11: a receipt the issuer's register does not hold is unauthenticated, even when signed by the trusted key", () => {
  const receipt = issue();
  assert.equal(present(receipt, { authority: { ...TEST_AUTHORITY, issuance: () => ({ registered: false }) } }).reason, "unauthenticated");
  assert.equal(
    verifyBindingReceiptAtBoundary(receipt, {
      workspace: "/root/src/repos/agent-realm",
      sessionId: "pc12306457de6",
      now: new Date(ISSUED.getTime() + 60_000),
      signerPublicKey: TEST_SIGNER_HEX,
      issuance: () => ({ registered: false }),
    }).reason,
    "unauthenticated",
  );
});

void test("FF-R-11: the monotonic time since issuance bounds the window when the wall clock was rewound", () => {
  const receipt = issue();
  const ttlMs = BINDING_RECEIPT_DEFAULT_TTL_SECONDS * 1000;
  const leewayMs = BINDING_RECEIPT_DEFAULT_SKEW_SECONDS * 1000;
  // The wall clock reads one minute after issuance (it was stepped back), while the issuer's monotonic clock says the receipt is
  // older than its ttl plus the leeway.
  const rewound = (elapsedMs: number | undefined): string =>
    present(receipt, {
      skewSeconds: BINDING_RECEIPT_DEFAULT_SKEW_SECONDS,
      authority: { ...TEST_AUTHORITY, issuance: () => ({ registered: true, elapsedMs }) },
    }).reason;
  assert.equal(rewound(ttlMs + leewayMs), "expired", "past the ttl and the leeway by the monotonic clock");
  assert.equal(rewound(ttlMs + leewayMs - 1), "accepted", "inside the leeway by the monotonic clock");
  assert.equal(rewound(60_000), "accepted", "a fresh receipt");
  assert.equal(rewound(undefined), "accepted", "a record of another boot leaves the wall window alone");
  const noLeeway = present(receipt, { authority: { ...TEST_AUTHORITY, issuance: () => ({ registered: true, elapsedMs: ttlMs }) } });
  assert.equal(noLeeway.reason, "expired", "with no leeway the ttl itself is the bound");
});

void test("FF-R-11: the register lookup is asked for the presented receipt's own digest", () => {
  const receipt = issue();
  const asked: string[] = [];
  present(receipt, {
    authority: {
      ...TEST_AUTHORITY,
      issuance: (digest) => {
        asked.push(digest);
        return { registered: true, elapsedMs: 0 };
      },
    },
  });
  assert.equal(asked.length, 1);
  assert.equal(asked[0], receipt.digest);
});
