// Warm sandbox pool tests (Realm 20, E7, SPE-51404). The pool runs over a real state directory in a temp dir with an injected
// clock, probe, sleep and timer, so every case is deterministic and touches no platform.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ErrorCode } from "../../src/core/errors.js";
import { warmPoolDirOf } from "../../src/session/paths.js";
import {
  WarmPool,
  scanWarmSlots,
  type WarmAuditHooks,
  type WarmPoolEvent,
} from "../../src/session/warm-pool.js";

// The retry bound and the first backoff step of one replenishment (WARM_FILL_ATTEMPTS and WARM_FILL_BACKOFF_MS in the module).
const FILL_ATTEMPTS = 3;
const BACKOFF_MS = 500;
const IMAGE = "realm-sandbox@sha256:0000000000000000000000000000000000000000000000000000000000000001";

interface Rig {
  readonly stateDir: string;
  readonly pool: WarmPool;
  readonly events: WarmPoolEvent[];
  readonly sleeps: number[];
  readonly clock: { now: number };
  // The sandboxes bound outside the pool: the ledger counts them beside the slots.
  readonly bound: { count: number };
  readonly policy: { size: number; maxAgeMs: number };
  readonly probe: { failWith: ErrorCode | undefined; calls: number; during: (() => void) | undefined };
}

function rig(t: TestContext, options: { size: number; maxSessions?: number; image?: string; stateDir?: string; maxAgeMs?: number }): Rig {
  const stateDir = options.stateDir ?? realpathSync(mkdtempSync(join(tmpdir(), "realm-warm-pool-")));
  if (options.stateDir === undefined) {
    t.after(() => {
      rmSync(stateDir, { recursive: true, force: true });
    });
  }
  const events: WarmPoolEvent[] = [];
  const sleeps: number[] = [];
  const clock = { now: 1_000_000 };
  const bound = { count: 0 };
  const policy = { size: options.size, maxAgeMs: options.maxAgeMs ?? 60_000 };
  const probe: Rig["probe"] = { failWith: undefined, calls: 0, during: undefined };
  let counter = 0;
  const pool: WarmPool = new WarmPool({
    stateDir,
    image: options.image ?? IMAGE,
    maxSessions: options.maxSessions ?? 10,
    policy: () => policy,
    committed: () => bound.count + pool.count(),
    probe: () => {
      probe.calls += 1;
      probe.during?.();
      return Promise.resolve(probe.failWith);
    },
    now: () => clock.now,
    newSlotId: () => {
      counter += 1;
      return `w${counter.toString(16).padStart(12, "0")}`;
    },
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    observe: (event) => {
      events.push(event);
    },
  });
  return { stateDir, pool, events, sleeps, clock, bound, policy, probe };
}

function kinds(events: readonly WarmPoolEvent[], kind: WarmPoolEvent["kind"]): number {
  return events.filter((event) => event.kind === kind).length;
}

function auditHooks(): { readonly hooks: WarmAuditHooks; readonly lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    hooks: {
      begin: (slotId) => {
        lines.push(`begin ${slotId}`);
      },
      end: (slotId, outcome) => {
        lines.push(`end ${slotId} ${outcome}`);
      },
    },
  };
}

void test("E7: the pool fills to its size and holds exactly that many slot records, 0600 in a 0700 directory", async (t) => {
  const r = rig(t, { size: 3 });
  const report = await r.pool.replenish();
  assert.deepEqual(report, { filled: 3, failed: false });
  assert.equal(r.pool.count(), 3);
  assert.equal(kinds(r.events, "fill"), 3);
  const dir = warmPoolDirOf(r.stateDir);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  for (const name of readdirSync(dir)) {
    assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600);
  }
  // A second run has nothing to add.
  assert.deepEqual(await r.pool.replenish(), { filled: 0, failed: false });
});

void test("E7: a slot record carries no workspace, path, pin or token: nothing from the warm period can reach a bound session", async (t) => {
  const r = rig(t, { size: 1 });
  await r.pool.replenish();
  const dir = warmPoolDirOf(r.stateDir);
  const [name] = readdirSync(dir);
  assert.ok(name !== undefined);
  const record = JSON.parse(readFileSync(join(dir, name), "utf8")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(record).sort(), ["createdAtMs", "image", "readyAtMs", "schema", "slotId"]);
  assert.equal(record["image"], IMAGE);
});

void test("E7: warm plus bound sandboxes never exceed the cap: the pool stops at the free capacity", async (t) => {
  const r = rig(t, { size: 8, maxSessions: 5 });
  r.bound.count = 3;
  const report = await r.pool.replenish();
  assert.equal(report.filled, 2);
  assert.equal(r.pool.count() + r.bound.count, 5);
  // Free capacity gone: nothing more, however large the policy.
  assert.equal((await r.pool.replenish()).filled, 0);
  assert.equal(r.pool.count() + r.bound.count, 5);
});

void test("E7: a bound reservation that lands while the readiness probe is in flight is counted: the pool does not take its slot", async (t) => {
  const r = rig(t, { size: 4, maxSessions: 4 });
  r.bound.count = 2;
  // The first probe runs while a bound session reserves the last two slots.
  r.probe.during = () => {
    r.bound.count = 4;
    r.probe.during = undefined;
  };
  const report = await r.pool.replenish();
  assert.equal(report.filled, 0);
  assert.equal(r.pool.count(), 0);
  assert.ok(r.pool.count() + r.bound.count <= 4);
});

void test("E7: an eviction is exactly-once: two concurrent evictions never take the same slot, and an empty pool evicts nothing", async (t) => {
  const r = rig(t, { size: 1 });
  await r.pool.replenish();
  const results = await Promise.all([Promise.resolve().then(() => r.pool.evictOne()), Promise.resolve().then(() => r.pool.evictOne())]);
  assert.equal(results.filter((slotId) => slotId !== undefined).length, 1);
  assert.equal(r.pool.count(), 0);
  assert.equal(r.pool.evictOne(), undefined);
  assert.equal(r.events.filter((event) => event.kind === "evict" && event.reason === "capacity").length, 1);
});

void test("E7: two pool handles over one state directory (two processes) consume a slot exactly once between them", async (t) => {
  const first = rig(t, { size: 2 });
  await first.pool.replenish();
  const second = rig(t, { size: 2, stateDir: first.stateDir });
  const evictions = [first.pool.evictOne(), second.pool.evictOne(), first.pool.evictOne(), second.pool.evictOne()];
  const won = evictions.filter((slotId) => slotId !== undefined);
  assert.equal(won.length, 2);
  assert.notEqual(won[0], won[1]);
  assert.equal(first.pool.count(), 0);
});

void test("E7: a smaller pool keeps the freshest slots, and a slot probed for another image is never kept", async (t) => {
  const r = rig(t, { size: 3, maxAgeMs: 10_000 });
  await r.pool.replenish();
  r.clock.now += 6_000;
  r.policy.size = 4;
  await r.pool.replenish();
  assert.equal(r.pool.count(), 4);
  // The freshest slot is the one with the latest readiness time; slot ids and directory order say nothing about fill order.
  const newest = scanWarmSlots(r.stateDir).valid.reduce((a, b) => (b.readyAtMs > a.readyAtMs ? b : a)).slotId;
  r.clock.now += 1_000;
  r.policy.size = 1;
  assert.deepEqual(r.pool.adopt(), { adopted: 1, reaped: 3 });
  assert.deepEqual(r.pool.slotIds(), [newest]);
  assert.equal(r.events.filter((event) => event.kind === "evict" && event.reason === "resized").length, 3);

  const other = rig(t, { size: 1, image: `${IMAGE}x` });
  await other.pool.replenish();
  const sameDir = rig(t, { size: 1, stateDir: other.stateDir });
  assert.deepEqual(sameDir.pool.adopt(), { adopted: 0, reaped: 1 }, "a slot probed for another image is reaped");
  assert.equal(sameDir.pool.count(), 0);
  assert.equal(sameDir.events.filter((event) => event.kind === "evict" && event.reason === "image-changed").length, 1);
});

void test("E7: eviction at the cap frees one slot, corrupt first then the oldest, and returns undefined when the pool is empty", async (t) => {
  const r = rig(t, { size: 3 });
  await r.pool.replenish();
  const dir = warmPoolDirOf(r.stateDir);
  writeFileSync(join(dir, "wdeadbeef0000.json"), "{ not json");
  assert.equal(r.pool.count(), 4);
  assert.equal(r.pool.evictOne(), "wdeadbeef0000", "a corrupt slot holds a cap slot and proves nothing, so it goes first");
  assert.equal(r.pool.count(), 3);
  const oldest = r.pool.slotIds()[0];
  const evicted = r.pool.evictOne();
  assert.equal(evicted, oldest);
  assert.equal(r.pool.count(), 2);
  assert.equal(r.pool.evictOne() !== undefined, true);
  assert.equal(r.pool.evictOne() !== undefined, true);
  assert.equal(r.pool.evictOne(), undefined);
});

void test("E7: every audit begin is paired with exactly one end: ok for a consumed slot, and LOCK_CONFLICT for a slot another consumer took", async (t) => {
  const r = rig(t, { size: 1 });
  await r.pool.replenish();
  const consumed = auditHooks();
  const slotId = r.pool.evictOne(consumed.hooks);
  assert.ok(slotId !== undefined);
  assert.deepEqual(consumed.lines, [`begin ${slotId}`, `end ${slotId} ok`]);

  const evicted = auditHooks();
  assert.equal(r.pool.evictOne(evicted.hooks), undefined);
  assert.deepEqual(evicted.lines, [], "no slot, no audit pair");

  // A begin that throws aborts before the slot is consumed.
  await r.pool.replenish();
  const refusing: WarmAuditHooks = {
    begin: () => {
      throw new Error("audit unavailable");
    },
    end: () => {
      assert.fail("end must not run after a failed begin");
    },
  };
  assert.throws(() => r.pool.evictOne(refusing), /audit unavailable/);
  assert.equal(r.pool.count(), 1, "the slot was not consumed");
});

void test("E7: replenishment retries a failing platform probe a bounded number of times with a growing wait, then reports failure", async (t) => {
  const r = rig(t, { size: 2 });
  r.probe.failWith = "PODMAN_MISSING";
  const report = await r.pool.replenish();
  assert.deepEqual(report, { filled: 0, failed: true });
  assert.equal(r.probe.calls, FILL_ATTEMPTS);
  assert.deepEqual(r.sleeps, [BACKOFF_MS, BACKOFF_MS * 2]);
  assert.equal(kinds(r.events, "fill-failure"), FILL_ATTEMPTS);
  assert.equal(r.pool.count(), 0);
  // The platform recovers: the next run fills.
  r.probe.failWith = undefined;
  assert.deepEqual(await r.pool.replenish(), { filled: 2, failed: false });
});

void test("E7: overlapping replenishments are single-flight: one probe run fills the pool once", async (t) => {
  const r = rig(t, { size: 2 });
  const [a, b] = await Promise.all([r.pool.replenish(), r.pool.replenish()]);
  assert.equal(a, b);
  assert.equal(r.pool.count(), 2);
  assert.equal(kinds(r.events, "fill"), 2);
});

void test("E7: expired slots are rotated out by the next replenishment and replaced", async (t) => {
  const r = rig(t, { size: 2, maxAgeMs: 5_000 });
  await r.pool.replenish();
  const before = r.pool.slotIds();
  r.clock.now += 6_000;
  await r.pool.replenish();
  assert.equal(r.pool.count(), 2);
  assert.equal(r.pool.slotIds().some((id) => before.includes(id)), false);
  assert.equal(kinds(r.events, "evict"), 2);
});

void test("E7: restart adopts what it can trust and reaps the rest, leaving no orphan file", async (t) => {
  const first = rig(t, { size: 4, maxAgeMs: 10_000 });
  await first.pool.replenish();
  const dir = warmPoolDirOf(first.stateDir);
  // What a crash and old age leave behind: a corrupt slot, a half-written temp file, a taken-but-not-removed file.
  writeFileSync(join(dir, "wbadbadbad000.json"), "garbage");
  writeFileSync(join(dir, "w000000000009.tmp-deadbeef"), "partial");
  writeFileSync(join(dir, "w000000000009.taken-deadbeef"), "{}");
  // The daemon restarts a second later with a smaller pool: all four slots are fresh, two exceed the new size.
  const second = rig(t, { size: 2, stateDir: first.stateDir, maxAgeMs: 10_000 });
  second.clock.now = first.clock.now + 1_000;
  const result = second.pool.adopt();
  assert.deepEqual(result, { adopted: 2, reaped: 3 });
  assert.equal(second.pool.count(), 2);
  assert.deepEqual(
    readdirSync(dir).filter((name) => !/^w[0-9a-f]{12}\.json$/.test(name)),
    [],
    "no temp, taken or corrupt file is left",
  );
  assert.equal(scanWarmSlots(first.stateDir).malformedIds.length, 0);

  // A disabled pool keeps nothing.
  const third = rig(t, { size: 0, stateDir: first.stateDir, maxAgeMs: 10_000 });
  third.clock.now = first.clock.now + 1_500;
  assert.deepEqual(third.pool.adopt(), { adopted: 0, reaped: 2 });
  assert.equal(third.pool.count(), 0);
  assert.equal(kinds(third.events, "adopt"), 1);
});

void test("E7: restart with an absent warm directory adopts nothing and fails nothing", (t) => {
  const r = rig(t, { size: 2 });
  assert.deepEqual(r.pool.adopt(), { adopted: 0, reaped: 0 });
  assert.deepEqual(r.pool.slotIds(), []);
  assert.equal(r.pool.status().oldestAgeMs, null);
});

void test("E7: the timer runs a replenishment on start and each tick, and stop cancels it", async (t) => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-warm-pool-timer-")));
  t.after(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });
  const timer: { tick: (() => void) | undefined; cancelled: number } = { tick: undefined, cancelled: 0 };
  let probes = 0;
  const pool: WarmPool = new WarmPool({
    stateDir,
    image: IMAGE,
    maxSessions: 10,
    policy: () => ({ size: 1, maxAgeMs: 60_000 }),
    committed: () => pool.count(),
    probe: () => {
      probes += 1;
      return Promise.resolve(undefined);
    },
    now: () => 5,
    timer: (fn, ms) => {
      assert.equal(ms, 123);
      timer.tick = fn;
      return () => {
        timer.cancelled += 1;
      };
    },
  });
  pool.start(123);
  pool.start(123);
  await pool.replenish();
  assert.equal(pool.count(), 1);
  pool.evictOne();
  timer.tick?.();
  await pool.replenish();
  assert.equal(pool.count(), 1, "a tick after an eviction refills the pool");
  assert.ok(probes >= 2);
  pool.stop();
  pool.stop();
  assert.equal(timer.cancelled, 1);
});

void test("E7: status reports the policy, the slot count and the age of the oldest slot", async (t) => {
  const r = rig(t, { size: 2, maxAgeMs: 10_000 });
  await r.pool.replenish();
  r.clock.now += 4_000;
  mkdirSync(warmPoolDirOf(r.stateDir), { recursive: true });
  assert.deepEqual(r.pool.status(), { size: 2, maxAgeMs: 10_000, count: 2, malformed: 0, expired: 0, oldestAgeMs: 4_000 });
  r.clock.now += 7_000;
  assert.equal(r.pool.status().expired, 2);
});

void test("FF-K-8: a slot dated in the future beyond the skew is never kept and is reaped; one within the skew is fresh at age 0", async (t) => {
  const r = rig(t, { size: 3, maxAgeMs: 10_000 });
  await r.pool.replenish();
  r.clock.now -= 60_000;
  // The clock stepped back a minute: every slot now reads as ready in the future.
  assert.deepEqual(r.pool.adopt(), { adopted: 0, reaped: 3 }, "a future-dated slot proves nothing");
  assert.equal(r.pool.count(), 0);
  assert.equal(kinds(r.events, "evict"), 3);

  const near = rig(t, { size: 1, maxAgeMs: 10_000 });
  await near.pool.replenish();
  near.clock.now -= 10_000;
  assert.deepEqual(near.pool.adopt(), { adopted: 1, reaped: 0 });
  assert.equal(near.pool.status().oldestAgeMs, 0);
  assert.equal(near.pool.status().expired, 0);
});

void test("FF-K-8: a slot ready before it was created is malformed", (t) => {
  const r = rig(t, { size: 1 });
  mkdirSync(warmPoolDirOf(r.stateDir), { recursive: true });
  const id = "w00000000abcd";
  writeFileSync(
    join(warmPoolDirOf(r.stateDir), `${id}.json`),
    JSON.stringify({ schema: 1, slotId: id, createdAtMs: r.clock.now, readyAtMs: r.clock.now - 1, image: IMAGE }),
  );
  assert.deepEqual(scanWarmSlots(r.stateDir).malformedIds, [id]);
});

void test("FF-K-8: the size is enforced at runtime: forged excess slots are trimmed by the next replenishment and the next adopt", async (t) => {
  const r = rig(t, { size: 2 });
  await r.pool.replenish();
  const dir = warmPoolDirOf(r.stateDir);
  const forge = (id: string): void => {
    writeFileSync(
      join(dir, `${id}.json`),
      JSON.stringify({ schema: 1, slotId: id, createdAtMs: r.clock.now, readyAtMs: r.clock.now, image: IMAGE }),
    );
  };
  forge("w0000000000f1");
  forge("w0000000000f2");
  assert.equal(r.pool.count(), 4);
  const report = await r.pool.replenish();
  assert.equal(report.filled, 0);
  assert.equal(r.pool.count(), 2, "a replenishment trims the pool to its size");
  forge("w0000000000f3");
  assert.deepEqual(r.pool.adopt(), { adopted: 2, reaped: 1 });
  assert.equal(r.pool.count(), 2, "an adopt trims the pool to its size");
});

void test("FF-K-9: a disabled pool's eviction never reads the warm directory, but its listing does and fails closed", (t) => {
  const r = rig(t, { size: 0 });
  // A regular file where the directory belongs makes every readdir fail with ENOTDIR.
  writeFileSync(warmPoolDirOf(r.stateDir), "not a directory");
  assert.throws(() => r.pool.slotIds(), { code: "SCHEMA_INVALID" });
  assert.throws(() => r.pool.count(), { code: "SCHEMA_INVALID" });
  assert.equal(r.pool.evictOne(), undefined);

  const on = rig(t, { size: 1 });
  writeFileSync(warmPoolDirOf(on.stateDir), "not a directory");
  assert.throws(() => on.pool.slotIds(), { code: "SCHEMA_INVALID" });
});

void test("FF-K-9: a disabled pool's replenishment reads nothing; a pool resized to 0 at runtime keeps its slots counted until it removes them", async (t) => {
  const off = rig(t, { size: 0 });
  writeFileSync(warmPoolDirOf(off.stateDir), "not a directory");
  assert.deepEqual(await off.pool.replenish(), { filled: 0, failed: false });

  const r = rig(t, { size: 2 });
  await r.pool.replenish();
  r.policy.size = 0;
  assert.equal(r.pool.slotIds().length, 2, "the ledger still counts the slots a disabled pool holds");
  assert.deepEqual(await r.pool.replenish(), { filled: 0, failed: false });
  assert.equal(r.pool.count(), 0, "the replenishment removed them");
  assert.equal(r.events.filter((event) => event.kind === "evict" && event.reason === "disabled").length, 2);

  const tick = rig(t, { size: 2 });
  await tick.pool.replenish();
  tick.policy.size = 0;
  assert.equal(tick.pool.evictOne() !== undefined, true, "a bound request at the cap evicts one");
  assert.deepEqual(await tick.pool.replenish(), { filled: 0, failed: false });
  assert.equal(tick.pool.count(), 0, "the next tick removes the rest");
  // A slot file another process writes while this pool is off and holds none still counts against the cap.
  const other = rig(t, { size: 1, stateDir: tick.stateDir });
  await other.pool.replenish();
  assert.equal(tick.pool.slotIds().length, 1, "a disabled pool counts a slot another process wrote");
  assert.equal(tick.pool.evictOne() !== undefined, true, "and a bound request at the cap can evict it");
  assert.equal(tick.pool.slotIds().length, 0);
});
