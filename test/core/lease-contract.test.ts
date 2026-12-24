import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decideFence,
  isReapReceipt,
  issueReapReceipt,
  leasePolicyOf,
  leaseNowMs,
  leaseViewOf,
  reapReceiptDigest,
  verifyReapReceipt,
  type LeaseRecord,
  type LeaseState,
  type ReapReceipt,
} from "../../src/core/lease-contract.js";
import { LIFECYCLE_CONTRACT_ID, LIFECYCLE_CONTRACT_VERSION } from "../../src/core/lifecycle-contract.js";
import type { LeasePolicy, Policy } from "../../src/contract/validate.js";

const SESSION = "p0123456789ab";
const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const POLICY: LeasePolicy = { mode: "enforce", ttlMs: 30_000, heartbeatMs: 10_000, wedgeAfterMs: 60_000 };

function lease(overrides: Partial<LeaseRecord> = {}): LeaseRecord {
  return {
    holder: "driver-a",
    token: 3,
    status: "held",
    ttlMs: 30_000,
    acquiredAt: new Date(T0).toISOString(),
    lastHeartbeatAt: new Date(T0).toISOString(),
    expiresAt: new Date(T0 + 30_000).toISOString(),
    ...overrides,
  };
}

function stateOf(record: LeaseRecord | null): LeaseState {
  return { schema: 1, sessionId: SESSION, counter: 3, lease: record };
}

function receipt(): ReapReceipt {
  return issueReapReceipt({
    sessionId: SESSION,
    holder: "driver-a",
    previousToken: 3,
    fencedToken: 4,
    lastHeartbeatAt: new Date(T0).toISOString(),
    overdueMs: 90_000,
    stateBefore: "active",
    reapedAt: new Date(T0 + 90_000).toISOString(),
  });
}

void test("E5: with no lease a tokenless call proceeds and any token is stale", () => {
  assert.equal(decideFence(null, T0, undefined), "ok");
  assert.equal(decideFence(stateOf(null), T0, undefined), "ok");
  assert.equal(decideFence(null, T0, 1), "LEASE_STALE_TOKEN");
  assert.equal(decideFence(stateOf(null), T0, 3), "LEASE_STALE_TOKEN");
});

void test("E5: a held, unexpired lease admits only its holder's current token", () => {
  const state = stateOf(lease());
  assert.equal(decideFence(state, T0 + 1, 3), "ok");
  assert.equal(decideFence(state, T0 + 1, 2), "LEASE_STALE_TOKEN", "an older token is stale");
  assert.equal(decideFence(state, T0 + 1, 4), "LEASE_STALE_TOKEN", "a token that was never issued is stale");
  assert.equal(decideFence(state, T0 + 1, undefined), "LEASE_HELD", "a call with no token cannot mutate while a driver holds the lease");
});

void test("E5: an expired lease is held by nobody: no token proceeds, a stale token is refused", () => {
  const state = stateOf(lease());
  const expiredAt = T0 + 30_000;
  assert.equal(decideFence(state, expiredAt - 1, 3), "ok", "the last millisecond of the ttl still holds");
  assert.equal(decideFence(state, expiredAt, 3), "LEASE_STALE_TOKEN", "the holder cannot revive an expired lease");
  assert.equal(decideFence(state, expiredAt, undefined), "ok");
});

void test("E5: a fenced lease refuses a tokenless call as fenced and every token as stale, however recent", () => {
  const state = stateOf(lease({ status: "fenced" }));
  assert.equal(decideFence(state, T0 + 1, undefined), "SESSION_FENCED");
  assert.equal(decideFence(state, T0 + 1, 3), "LEASE_STALE_TOKEN");
  assert.equal(decideFence(state, T0 + 1, 4), "LEASE_STALE_TOKEN");
});

void test("E5: the status view reports free, held, expired and fenced, and never carries the fencing token", () => {
  assert.equal(leaseViewOf(null, POLICY, T0).state, "free");
  const held = leaseViewOf(stateOf(lease()), POLICY, T0 + 1);
  assert.equal(held.state, "held");
  assert.equal(held.holder, "driver-a");
  assert.equal(leaseViewOf(stateOf(lease()), POLICY, T0 + 30_000).state, "expired");
  assert.equal(leaseViewOf(stateOf(lease({ status: "fenced" })), POLICY, T0 + 1).state, "fenced");
  for (const view of [held, leaseViewOf(stateOf(lease({ status: "fenced" })), POLICY, T0)]) {
    assert.equal(JSON.stringify(view).includes('"token"'), false, "the token is the holder's credential, not status");
  }
  assert.deepEqual([held.ttlMs, held.heartbeatMs, held.wedgeAfterMs, held.mode], [30_000, 10_000, 60_000, "enforce"]);
  assert.equal(leaseViewOf(null, POLICY, T0, receipt()).lastReap?.fencedToken, 4);
});

void test("FF-L-5: the status view tells a host to take the lease only when the policy sets hostAcquire", () => {
  assert.equal(Object.hasOwn(leaseViewOf(null, POLICY, T0), "hostAcquire"), false);
  assert.equal(Object.hasOwn(leaseViewOf(null, { ...POLICY, hostAcquire: false }, T0), "hostAcquire"), false);
  assert.equal(leaseViewOf(null, { ...POLICY, hostAcquire: true }, T0).hostAcquire, true);
  assert.equal(leaseViewOf(stateOf(lease()), { ...POLICY, hostAcquire: true }, T0 + 1).hostAcquire, true);
});

void test("E5: leasePolicyOf returns the policy member, or the enforcing default for a hand-built policy", () => {
  const given: LeasePolicy = { mode: "off", ttlMs: 2000, heartbeatMs: 500, wedgeAfterMs: 4000 };
  const base = { mode: "fail-closed", workspaceRoots: [], credentialAllow: [], egressAllow: [], shellEnabled: false, startupBudgetMs: 1, toolQueueMs: 1 } satisfies Policy;
  assert.deepEqual(leasePolicyOf({ ...base, leases: given }), given);
  const fallback = leasePolicyOf(base);
  assert.equal(fallback.mode, "enforce");
  assert.ok(fallback.heartbeatMs < fallback.ttlMs && fallback.ttlMs <= fallback.wedgeAfterMs, "the fallback satisfies the loader's ordering");
});

void test("E5: a reap receipt names the lifecycle contract that judged the transition and verifies by its digest", () => {
  const issued = receipt();
  assert.equal(issued.stateAfter, "unbound");
  assert.equal(issued.lifecycleContractId, LIFECYCLE_CONTRACT_ID);
  assert.equal(issued.lifecycleContractVersion, LIFECYCLE_CONTRACT_VERSION);
  assert.match(issued.digest, /^[0-9a-f]{64}$/);
  assert.equal(reapReceiptDigest(issued), issued.digest);
  assert.equal(isReapReceipt(issued), true);
  assert.deepEqual(verifyReapReceipt(issued, { sessionId: SESSION, auditDigest: issued.digest }), {
    accepted: true,
    contractId: "realm-session-lease",
    contractVersion: "1.0",
    reason: "accepted",
  });
});

void test("E5: a tampered receipt is refused: by its digest, and when it is re-digested, by the audit chain's digest", () => {
  const issued = receipt();
  const forged: ReapReceipt = { ...issued, holder: "someone-else" };
  assert.equal(verifyReapReceipt(forged).reason, "digest-mismatch");
  assert.equal(verifyReapReceipt({ ...issued, overdueMs: 1 }).accepted, false);
  const redigested: ReapReceipt = { ...forged, digest: reapReceiptDigest(forged) };
  assert.equal(verifyReapReceipt(redigested).accepted, true, "a re-digested body is self-consistent: the digest proves no issuance");
  assert.equal(verifyReapReceipt(redigested, { auditDigest: issued.digest }).reason, "audit-mismatch");
  assert.equal(verifyReapReceipt(issued, { sessionId: "p999999999999" }).reason, "session-mismatch");
});

void test("E5: a receipt with a missing key, an extra key, another version or a bad field is malformed", () => {
  const issued = receipt();
  const missing = Object.fromEntries(Object.entries(issued).filter(([key]) => key !== "holder"));
  for (const candidate of [
    missing,
    { ...issued, extra: 1 },
    { ...issued, contractVersion: "2.0" },
    { ...issued, reason: "idle" },
    { ...issued, stateBefore: "sleeping" },
    { ...issued, stateAfter: "active" },
    { ...issued, fencedToken: issued.previousToken },
    { ...issued, digest: "abc" },
    { ...issued, reapedAt: "yesterday" },
    null,
    "receipt",
    [issued],
  ]) {
    assert.equal(verifyReapReceipt(candidate).reason, "malformed", JSON.stringify(candidate));
  }
});

void test("E5: a lease is judged at its last heartbeat plus the monotonic time since, whatever the wall clock did", () => {
  const stamped = lease({ monotonic: { bootId: "boot-1", heartbeatMs: 5_000 } });
  // The wall clock stepped back an hour and forward a day: only the 31 s of monotonic time count.
  assert.equal(leaseNowMs(stamped, T0 - 3_600_000, { bootId: "boot-1", ms: 36_000 }), T0 + 31_000);
  assert.equal(leaseNowMs(stamped, T0 + 86_400_000, { bootId: "boot-1", ms: 36_000 }), T0 + 31_000);
  assert.equal(decideFence(stateOf(stamped), leaseNowMs(stamped, T0 - 3_600_000, { bootId: "boot-1", ms: 36_000 }), 3), "LEASE_STALE_TOKEN", "the dead driver's lease expired despite the backward step");
});

void test("E5: with no stamp, no source, another boot or a reading that went backwards a lease is judged on the wall clock", () => {
  const stamped = lease({ monotonic: { bootId: "boot-1", heartbeatMs: 5_000 } });
  const wall = T0 + 12_345;
  assert.equal(leaseNowMs(lease(), wall, { bootId: "boot-1", ms: 36_000 }), wall, "a record without a stamp");
  assert.equal(leaseNowMs(stamped, wall, null), wall, "a store without a source");
  assert.equal(leaseNowMs(stamped, wall, { bootId: "boot-2", ms: 36_000 }), wall, "a reading of another boot means nothing");
  assert.equal(leaseNowMs(stamped, wall, { bootId: "boot-1", ms: 4_000 }), wall, "a reading before the heartbeat is not trusted");
  assert.equal(leaseNowMs(null, wall, { bootId: "boot-1", ms: 36_000 }), wall);
});
