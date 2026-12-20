import assert from "node:assert/strict";
import { test } from "node:test";
import { RealmError } from "../../src/core/errors.js";
import { leaseReplyOf } from "../../src/daemon/lease-reply.js";

const GRANT = {
  sessionId: "s",
  holder: "omp-a",
  token: 3,
  ttlMs: 30_000,
  heartbeatMs: 10_000,
  acquiredAt: "2026-01-01T00:00:00.000Z",
  lastHeartbeatAt: "2026-01-01T00:00:00.000Z",
  expiresAt: "2026-01-01T00:00:30.000Z",
};

const invalid = (error: unknown): boolean => error instanceof RealmError && error.code === "SCHEMA_INVALID";

void test("FF-L-5: a grant is accepted only for the op, holder and token shape the host asked for", () => {
  const reply = leaseReplyOf({ op: "acquire", holder: "omp-a" }, { op: "acquire", grant: GRANT });
  assert.equal(reply.op === "acquire" ? reply.grant.token : 0, 3);
  assert.throws(() => leaseReplyOf({ op: "acquire", holder: "omp-b" }, { op: "acquire", grant: GRANT }), invalid, "another holder's grant is not ours");
  assert.throws(() => leaseReplyOf({ op: "acquire", holder: "omp-a" }, { op: "renew", grant: GRANT }), invalid, "the wrong op");
  assert.throws(() => leaseReplyOf({ op: "acquire", holder: "omp-a" }, { op: "acquire", grant: { ...GRANT, token: 0 } }), invalid, "a token below 1");
  assert.throws(() => leaseReplyOf({ op: "renew", holder: "omp-a", token: 3 }, { op: "renew", grant: { ...GRANT, token: "3" } }), invalid, "a token that is not a number");
  assert.throws(() => leaseReplyOf({ op: "acquire", holder: "omp-a" }, null), invalid);
});

void test("FF-L-5: a status reply carries the cadence and whether hosts take the lease; release must acknowledge", () => {
  const view = { mode: "enforce", state: "free", ttlMs: 30_000, heartbeatMs: 10_000, wedgeAfterMs: 60_000 };
  assert.deepEqual(leaseReplyOf({ op: "status" }, { op: "status", lease: view }), { op: "status", hostAcquire: false, ttlMs: 30_000, heartbeatMs: 10_000 });
  const asked = leaseReplyOf({ op: "status" }, { op: "status", lease: { ...view, hostAcquire: true } });
  assert.equal(asked.op === "status" && asked.hostAcquire, true);
  assert.throws(() => leaseReplyOf({ op: "status" }, { op: "status", lease: { ...view, hostAcquire: "yes" } }), invalid);
  assert.throws(() => leaseReplyOf({ op: "status" }, { op: "status", lease: { ...view, ttlMs: 0 } }), invalid);
  assert.throws(() => leaseReplyOf({ op: "release", holder: "omp-a", token: 3 }, { op: "release", released: false }), invalid);
  assert.deepEqual(leaseReplyOf({ op: "release", holder: "omp-a", token: 3 }, { op: "release", released: true }), { op: "release", released: true });
});
