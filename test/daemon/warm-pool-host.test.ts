// The daemon's warm-pool wiring (Realm 20, E7): the pool inside the one admission ledger, the claim and eviction audit pairs,
// the log lines and the metrics. Real state directory, real ledger, injected clock and probe.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validate } from "../../src/contract/validate.js";
import { RealmError } from "../../src/core/errors.js";
import { createMetrics } from "../../src/observe/metrics.js";
import { nullLogger } from "../../src/observe/logger.js";
import { MAX_CONCURRENT_SESSIONS } from "../../src/runtime/hardening.js";
import { AdmissionLedger } from "../../src/daemon/admission.js";
import { createDaemonWarmPool, warmPoolPolicyOf } from "../../src/daemon/warm-pool-host.js";

type DaemonWarmPool = ReturnType<typeof createDaemonWarmPool>;

const IMAGE = "realm-sandbox@sha256:0000000000000000000000000000000000000000000000000000000000000002";

interface Rig {
  readonly stateDir: string;
  readonly warm: DaemonWarmPool;
  readonly ledger: AdmissionLedger;
  readonly metrics: ReturnType<typeof createMetrics>;
  readonly sessions: string[];
}

function rig(t: TestContext, size: number, maxSessions: number, stateDir?: string): Rig {
  const dir = stateDir ?? realpathSync(mkdtempSync(join(tmpdir(), "realm-warm-host-")));
  if (stateDir === undefined) {
    t.after(() => {
      rmSync(dir, { recursive: true, force: true });
    });
  }
  const policy = validate("policy", { warmPool: { size } });
  assert.ok(policy.ok);
  const metrics = createMetrics({ now: () => new Date(0), monotonicMs: () => 0 });
  const sessions: string[] = [];
  let counter = 0;
  const warm: DaemonWarmPool = createDaemonWarmPool({
    stateDir: dir,
    image: IMAGE,
    policy: policy.value,
    maxSessions,
    committed: () => ledger.committedCount(),
    probe: () => Promise.resolve(undefined),
    now: () => 2_000_000,
    metrics,
    logger: nullLogger,
    newSlotId: () => {
      counter += 1;
      return `w${counter.toString(16).padStart(12, "0")}`;
    },
    sleep: () => Promise.resolve(),
  });
  const ledger: AdmissionLedger = new AdmissionLedger({
    maxSessions,
    recordedIds: () => [...sessions, ...warm.slotIds()],
    evictWarm: (claimantId) => warm.evictFor(claimantId),
  });
  return { stateDir: dir, warm, ledger, metrics, sessions };
}

function auditOf(stateDir: string, sessionId: string): Array<Record<string, unknown>> {
  const file = join(stateDir, "audit", `${sessionId}.jsonl`);
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

void test("E7: the warmPool schema maximum is the session cap, so the policy can lower the pool and never raise the cap", () => {
  assert.equal(MAX_CONCURRENT_SESSIONS, 10);
  assert.equal(validate("policy", { warmPool: { size: MAX_CONCURRENT_SESSIONS } }).ok, true);
  assert.equal(validate("policy", { warmPool: { size: MAX_CONCURRENT_SESSIONS + 1 } }).ok, false);
  assert.deepEqual(warmPoolPolicyOf({ mode: "fail-closed", workspaceRoots: [], credentialAllow: [], egressAllow: [], shellEnabled: false, startupBudgetMs: 1, toolQueueMs: 1 }), { size: 0, maxAgeMs: 300_000 });
});

void test("E7: the pool fills inside the cap with bound sessions counted, and the ledger never reports more than the cap", async (t) => {
  const r = rig(t, 6, 4);
  r.sessions.push("pa", "pb");
  await r.warm.pool.replenish();
  assert.equal(r.warm.slotIds().length, 2);
  assert.equal(r.ledger.committedCount(), 4);
  assert.equal(r.metrics.snapshot().warmPool?.fills, 2);
});

void test("E7: a bound request at the cap evicts a warm slot first and is admitted; the cap is unchanged and the eviction is an audit pair under the requester", async (t) => {
  const r = rig(t, 3, 3);
  await r.warm.pool.replenish();
  assert.equal(r.ledger.committedCount(), 3);
  r.ledger.reserve("pnew");
  assert.equal(r.ledger.isCommitted("pnew"), true);
  assert.equal(r.warm.slotIds().length, 2);
  assert.equal(r.ledger.committedCount(), 3, "warm plus bound still equals the cap");
  const lines = auditOf(r.stateDir, "pnew");
  assert.deepEqual(
    lines.map((line) => [line["tool"], line["phase"], line["outcome"]]),
    [
      ["warm.evict", "admission", "ok"],
      ["warm.evict", "result", "ok"],
    ],
  );
  assert.equal(lines[0]?.["correlationId"], lines[1]?.["correlationId"], "the pair shares one correlation id");
  assert.equal(r.metrics.snapshot().warmPool?.evictions, 1);

  // Fill the rest with bound sessions, evicting the remaining slots one by one, then the next request is refused.
  r.ledger.reserve("pb");
  r.ledger.reserve("pc");
  assert.equal(r.warm.slotIds().length, 0);
  assert.throws(
    () => {
      r.ledger.reserve("pd");
    },
    (error: unknown) => error instanceof RealmError && error.code === "POLICY_DENIED" && error.message.includes("(3 of 3 sandboxes active)"),
  );
  assert.equal(r.ledger.committedCount(), 3);
});

void test("E7: a claim consumes one fresh slot, writes the claim audit pair into the claimant's file, and the claimant's own reservation then takes its cap slot", async (t) => {
  const r = rig(t, 2, 2);
  await r.warm.pool.replenish();
  const claim = r.warm.claimFor("pclaimant");
  assert.ok(claim !== undefined);
  assert.equal(r.warm.slotIds().length, 1);
  r.ledger.reserve("pclaimant");
  assert.equal(r.ledger.committedCount(), 2);
  assert.deepEqual(
    auditOf(r.stateDir, "pclaimant").map((line) => [line["tool"], line["phase"], line["outcome"]]),
    [
      ["warm.claim", "admission", "ok"],
      ["warm.claim", "result", "ok"],
    ],
  );
  assert.equal(r.metrics.snapshot().warmPool?.claims, 1);
  // Nothing of the claimant reached the slot directory: only slot files remain there.
  assert.deepEqual(readdirSync(join(r.stateDir, "warm")).filter((name) => !/^w[0-9a-f]{12}\.json$/.test(name)), []);
});

void test("E7: an eviction at the cap with an empty pool writes no audit line and the request is refused", (t) => {
  const r = rig(t, 1, 1);
  r.sessions.push("pa");
  assert.throws(() => {
    r.ledger.reserve("pb");
  }, RealmError);
  assert.throws(() => readFileSync(join(r.stateDir, "audit", "pb.jsonl")), /ENOENT/);
});

void test("E7: a restart over the same state directory adopts the fresh slots, counts them in the new ledger and strands none", async (t) => {
  const first = rig(t, 3, 5);
  await first.warm.pool.replenish();
  const second = rig(t, 2, 5, first.stateDir);
  const adopted = second.warm.pool.adopt();
  assert.deepEqual(adopted, { adopted: 2, reaped: 1 });
  assert.equal(second.ledger.committedCount(), 2);
  assert.equal(second.metrics.snapshot().warmPool?.adopted, 2);
  assert.equal(second.metrics.snapshot().warmPool?.reaped, 1);
  assert.equal(readdirSync(join(first.stateDir, "warm")).length, 2);
});
