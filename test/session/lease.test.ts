import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import { issueReapReceipt, type ReapReceipt } from "../../src/core/lease-contract.js";
import type { LeasePolicy } from "../../src/contract/validate.js";
import { LeaseStore, type MonotonicSource } from "../../src/session/lease.js";

const SESSION = "p0123456789ab";
const OTHER_SESSION = "pba9876543210";
const POLICY: LeasePolicy = { mode: "enforce", ttlMs: 30_000, heartbeatMs: 10_000, wedgeAfterMs: 60_000 };

const scratch: string[] = [];
after(() => {
  for (const dir of scratch) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface World {
  readonly stateDir: string;
  readonly leasesDir: string;
  now: number;
  // The monotonic clock of boot-1, in milliseconds, which the tests move independently of the wall clock.
  mono: number;
  readonly clock: () => Date;
  // A store over the same state directory and clock: what a restarted daemon builds.
  store(): LeaseStore;
  // The same, measuring lease time on the monotonic source of the given boot.
  monotonicStore(bootId?: string): LeaseStore;
}

function world(): World {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-lease-")));
  scratch.push(stateDir);
  const state = {
    stateDir,
    leasesDir: join(stateDir, "leases"),
    now: Date.parse("2026-12-01T00:00:00.000Z"),
    mono: 1_000_000,
    clock: (): Date => new Date(state.now),
    store: (): LeaseStore => new LeaseStore(stateDir, state.clock),
    monotonicStore: (bootId = "boot-1"): LeaseStore => {
      const source: MonotonicSource = { bootId, nowMs: () => state.mono };
      return new LeaseStore(stateDir, state.clock, source);
    },
  };
  return state;
}

function codeOf(work: () => unknown): ErrorCode | undefined {
  try {
    work();
  } catch (error: unknown) {
    assert.ok(error instanceof RealmError, "a typed catalogue error");
    return error.code;
  }
  return undefined;
}

void test("E5: acquire issues token 1 and persists the lease in a private directory and a private file", () => {
  const w = world();
  const grant = w.store().acquire(SESSION, "driver-a", POLICY);
  assert.equal(grant.token, 1);
  assert.equal(grant.holder, "driver-a");
  assert.equal(grant.ttlMs, 30_000);
  assert.equal(grant.heartbeatMs, 10_000);
  assert.equal(grant.expiresAt, new Date(w.now + 30_000).toISOString());
  assert.equal(statSync(w.leasesDir).mode & 0o777, 0o700);
  assert.equal(statSync(join(w.leasesDir, `${SESSION}.lease.json`)).mode & 0o777, 0o600);
  assert.equal(w.store().read(SESSION)?.counter, 1);
});

void test("E5: two concurrent acquires leave exactly one holder; the other is refused LEASE_HELD, which is retryable", async () => {
  const w = world();
  const store = w.store();
  const results = await Promise.allSettled([
    Promise.resolve().then(() => store.acquire(SESSION, "driver-a", POLICY)),
    Promise.resolve().then(() => w.store().acquire(SESSION, "driver-b", POLICY)),
  ]);
  let winner: string | undefined;
  let granted = 0;
  const refusals: unknown[] = [];
  for (const result of results) {
    if (result.status === "fulfilled") {
      granted += 1;
      winner = result.value.holder;
    } else {
      refusals.push(result.reason);
    }
  }
  assert.equal(granted, 1, "exactly one acquire wins");
  assert.equal(refusals.length, 1);
  const reason = refusals[0];
  assert.ok(reason instanceof RealmError);
  assert.equal(reason.code, "LEASE_HELD");
  assert.equal(reason.retryable, true);
  assert.equal(w.store().read(SESSION)?.lease?.holder, winner);
  assert.equal(w.store().read(SESSION)?.counter, 1, "the loser consumed no token");
});

void test("FF-L-2: the same holder label acquiring again while live is refused LEASE_HELD and is handed no token", () => {
  const w = world();
  const first = w.store().acquire(SESSION, "driver-a", POLICY);
  w.now += 5_000;
  assert.equal(codeOf(() => w.store().acquire(SESSION, "driver-a", POLICY)), "LEASE_HELD");
  const state = w.store().read(SESSION);
  assert.equal(state?.lease?.token, first.token, "the live lease is untouched");
  assert.equal(state.lease.expiresAt, first.expiresAt, "a refused acquire extends nothing");
  assert.equal(w.store().renew(SESSION, "driver-a", first.token, POLICY).token, first.token, "the holder renews with its token");
  w.now += 31_000;
  assert.equal(w.store().acquire(SESSION, "driver-a", POLICY).token, first.token + 1, "after expiry the label acquires a new token");
});

void test("FF-L-5: renewals never extend a lease past its maximum life, and the next acquire then takes the session", () => {
  const w = world();
  const policy: LeasePolicy = { ...POLICY, maxLifeMs: 50_000 };
  const first = w.store().acquire(SESSION, "driver-a", policy);
  const bound = new Date(Date.parse(first.acquiredAt) + 50_000).toISOString();
  w.now += 25_000;
  assert.equal(w.store().renew(SESSION, "driver-a", first.token, policy).expiresAt, bound, "the heartbeat is clamped to the lease's maximum life");
  w.now += 24_000;
  assert.equal(w.store().renew(SESSION, "driver-a", first.token, policy).expiresAt, bound, "a later heartbeat does not move the bound");
  w.now += 1_000;
  assert.equal(codeOf(() => w.store().renew(SESSION, "driver-a", first.token, policy)), "LEASE_STALE_TOKEN", "a renew at the bound is stale");
  assert.equal(codeOf(() => { w.store().check(SESSION, undefined); }), undefined, "the lease has ended, so a tokenless call proceeds");
  assert.equal(w.store().acquire(SESSION, "driver-b", policy).token, first.token + 1);
});

void test("FF-L-5: a policy without maxLifeMs still bounds a lease by the contract default", () => {
  const w = world();
  const first = w.store().acquire(SESSION, "driver-a", POLICY);
  const fourHoursMs = 4 * 60 * 60 * 1000;
  let renewals = 0;
  for (; renewals < 10_000; renewals += 1) {
    w.now += 25_000;
    if (codeOf(() => w.store().renew(SESSION, "driver-a", first.token, POLICY)) === "LEASE_STALE_TOKEN") {
      break;
    }
  }
  assert.ok(renewals > 0 && renewals < 10_000, "heartbeating forever ends at the default maximum life");
  assert.ok(w.now - Date.parse(first.acquiredAt) >= fourHoursMs - 25_000, "the lease lived to about the default bound");
  assert.ok(w.now - Date.parse(first.acquiredAt) <= fourHoursMs + 25_000);
});

void test("E5: the fencing token is strictly increasing across releases, expiries, fences and daemon restarts", () => {
  const w = world();
  const issued: number[] = [];
  issued.push(w.store().acquire(SESSION, "driver-a", POLICY).token);
  w.store().release(SESSION, "driver-a", issued[0] ?? 0);
  // A restarted daemon builds a fresh store over the same state directory and reads the counter back.
  issued.push(w.store().acquire(SESSION, "driver-b", POLICY).token);
  w.now += 31_000;
  issued.push(w.store().acquire(SESSION, "driver-c", POLICY).token);
  const fenced = w.store().fence(SESSION);
  assert.equal(fenced?.previousToken, issued[2]);
  w.store().end(SESSION);
  issued.push(w.store().acquire(SESSION, "driver-d", POLICY).token);
  assert.deepEqual(issued, [1, 2, 3, 5], "the fence consumed token 4: the counter never repeats a number");
  for (let index = 1; index < issued.length; index += 1) {
    assert.ok((issued[index] ?? 0) > (issued[index - 1] ?? 0));
  }
  assert.equal(w.store().read(OTHER_SESSION), null, "counters are per session");
  assert.equal(w.store().acquire(OTHER_SESSION, "driver-a", POLICY).token, 1);
});

void test("E5: a heartbeat extends the ttl; without one the lease expires and frees the session for another holder", () => {
  const w = world();
  const store = w.store();
  const grant = store.acquire(SESSION, "driver-a", POLICY);
  w.now += 20_000;
  const renewed = store.renew(SESSION, "driver-a", grant.token, POLICY);
  assert.equal(renewed.expiresAt, new Date(w.now + 30_000).toISOString());
  assert.equal(renewed.lastHeartbeatAt, new Date(w.now).toISOString());
  w.now += 20_000;
  assert.equal(codeOf(() => { store.check(SESSION, grant.token); }), undefined, "40 s after the grant, the renewal at 20 s keeps the lease live");
  assert.equal(codeOf(() => { store.acquire(SESSION, "driver-b", POLICY); }), "LEASE_HELD");
  w.now += 31_000;
  assert.equal(codeOf(() => { store.check(SESSION, grant.token); }), "LEASE_STALE_TOKEN", "without a heartbeat the holder's token goes stale at expiry");
  const next = store.acquire(SESSION, "driver-b", POLICY);
  assert.equal(next.token, grant.token + 1);
  assert.equal(codeOf(() => { store.check(SESSION, grant.token); }), "LEASE_STALE_TOKEN");
  assert.equal(codeOf(() => { store.check(SESSION, next.token); }), undefined);
});

void test("E5: renew and release refuse a wrong holder, a wrong token, an expired lease and a fenced lease with their own codes", () => {
  const w = world();
  const store = w.store();
  const grant = store.acquire(SESSION, "driver-a", POLICY);
  assert.equal(codeOf(() => store.renew(SESSION, "driver-b", grant.token, POLICY)), "LEASE_STALE_TOKEN");
  assert.equal(codeOf(() => store.renew(SESSION, "driver-a", grant.token + 1, POLICY)), "LEASE_STALE_TOKEN");
  assert.equal(codeOf(() => { store.release(SESSION, "driver-b", grant.token); }), "LEASE_STALE_TOKEN");
  assert.equal(codeOf(() => store.renew(OTHER_SESSION, "driver-a", 1, POLICY)), "LEASE_STALE_TOKEN", "no lease at all");
  w.now += 30_000;
  assert.equal(codeOf(() => store.renew(SESSION, "driver-a", grant.token, POLICY)), "LEASE_STALE_TOKEN", "an expired lease is acquired again, never revived");
  const fresh = store.acquire(SESSION, "driver-a", POLICY);
  store.fence(SESSION);
  assert.equal(codeOf(() => store.renew(SESSION, "driver-a", fresh.token, POLICY)), "SESSION_FENCED");
  assert.equal(codeOf(() => { store.release(SESSION, "driver-a", fresh.token); }), "SESSION_FENCED");
});

void test("E5: release frees the lease at once; the released token is stale afterwards and the counter is kept", () => {
  const w = world();
  const store = w.store();
  const grant = store.acquire(SESSION, "driver-a", POLICY);
  store.release(SESSION, "driver-a", grant.token);
  assert.equal(codeOf(() => { store.check(SESSION, grant.token); }), "LEASE_STALE_TOKEN");
  assert.equal(codeOf(() => { store.check(SESSION, undefined); }), undefined);
  assert.equal(store.read(SESSION)?.counter, 1);
  assert.equal(store.acquire(SESSION, "driver-b", POLICY).token, 2);
});

void test("E5: a fence advances the counter once, is idempotent, and leaves the old driver stale and a tokenless caller fenced until the session ends", () => {
  const w = world();
  const store = w.store();
  const grant = store.acquire(SESSION, "driver-a", POLICY);
  const first = store.fence(SESSION);
  const second = store.fence(SESSION);
  assert.deepEqual(first, { holder: "driver-a", previousToken: 1, fencedToken: 2, lastHeartbeatAt: new Date(w.now).toISOString() });
  assert.deepEqual(second, first, "a retried reap reads the same fence");
  assert.equal(store.read(SESSION)?.counter, 2);
  assert.equal(codeOf(() => { store.check(SESSION, grant.token); }), "LEASE_STALE_TOKEN");
  assert.equal(codeOf(() => { store.check(SESSION, undefined); }), "SESSION_FENCED");
  assert.equal(codeOf(() => { store.checkNotFenced(SESSION); }), "SESSION_FENCED");
  store.end(SESSION);
  assert.equal(codeOf(() => { store.check(SESSION, undefined); }), undefined, "a new life of the session starts unfenced");
  assert.equal(codeOf(() => { store.check(SESSION, grant.token); }), "LEASE_STALE_TOKEN", "the old driver stays out");
  assert.equal(store.fence(OTHER_SESSION), null, "nothing to fence on a session that was never leased");
});

void test("E5: a session that was never leased is unaffected, and a made-up token is stale", () => {
  const store = world().store();
  assert.equal(codeOf(() => { store.check(SESSION, undefined); }), undefined);
  assert.equal(codeOf(() => { store.check(SESSION, 7); }), "LEASE_STALE_TOKEN");
});

void test("E5: while a driver holds the lease a tokenless caller is refused LEASE_HELD and a different token is stale", () => {
  const w = world();
  const store = w.store();
  const grant = store.acquire(SESSION, "driver-a", POLICY);
  assert.equal(codeOf(() => { store.check(SESSION, undefined); }), "LEASE_HELD");
  assert.equal(codeOf(() => { store.check(SESSION, grant.token + 1); }), "LEASE_STALE_TOKEN");
  assert.equal(codeOf(() => { store.check(SESSION, grant.token); }), undefined);
});

void test("E5: fail closed: a record that cannot be parsed or verified refuses every operation with LEASE_STORE_FAILED", () => {
  const w = world();
  const grant = w.store().acquire(SESSION, "driver-a", POLICY);
  const file = join(w.leasesDir, `${SESSION}.lease.json`);
  const good = readFileSync(file, "utf8");
  const record: unknown = JSON.parse(good);
  const damaged: readonly string[] = [
    "{ not json",
    "",
    JSON.stringify({ ...(record as object), extra: true }),
    JSON.stringify({ ...(record as object), sessionId: OTHER_SESSION }),
    JSON.stringify({ ...(record as object), counter: 0 }),
    JSON.stringify({ ...(record as object), schema: 2 }),
  ];
  for (const text of damaged) {
    writeFileSync(file, text);
    for (const run of [
      () => { w.store().check(SESSION, grant.token); },
      () => { w.store().check(SESSION, undefined); },
      () => w.store().acquire(SESSION, "driver-b", POLICY),
      () => w.store().renew(SESSION, "driver-a", grant.token, POLICY),
      () => w.store().fence(SESSION),
    ]) {
      const error = (() => {
        try {
          run();
        } catch (caught: unknown) {
          return caught;
        }
        return undefined;
      })();
      assert.ok(error instanceof RealmError, `refused for ${text.slice(0, 20)}`);
      assert.equal(error.code, "LEASE_STORE_FAILED");
      assert.equal(error.retryable, false);
    }
  }
  assert.deepEqual(w.store().list().unreadable, [SESSION], "the listing names the unreadable record");
});

void test("E5: fail closed: a lease directory that is a symlink or not mode 0700 refuses reads and writes", () => {
  const widened = world();
  widened.store().acquire(SESSION, "driver-a", POLICY);
  chmodSync(widened.leasesDir, 0o755);
  assert.equal(codeOf(() => { widened.store().check(SESSION, undefined); }), "LEASE_STORE_FAILED");
  assert.equal(codeOf(() => widened.store().acquire(OTHER_SESSION, "driver-a", POLICY)), "LEASE_STORE_FAILED");
  assert.equal(codeOf(() => widened.store().list()), "LEASE_STORE_FAILED");

  const linked = world();
  const elsewhere = join(linked.stateDir, "elsewhere");
  mkdirSync(elsewhere, { mode: 0o700 });
  symlinkSync(elsewhere, linked.leasesDir);
  assert.equal(codeOf(() => { linked.store().check(SESSION, undefined); }), "LEASE_STORE_FAILED");
  assert.equal(codeOf(() => linked.store().acquire(SESSION, "driver-a", POLICY)), "LEASE_STORE_FAILED");
});

void test("E5: a session id that could name a path is refused before the store is touched", () => {
  const store = world().store();
  for (const bad of ["", "../x", "a/b", ".hidden"]) {
    assert.equal(codeOf(() => { store.check(bad, undefined); }), "SCHEMA_INVALID");
    assert.equal(codeOf(() => store.acquire(bad, "driver-a", POLICY)), "SCHEMA_INVALID");
  }
  assert.equal(codeOf(() => store.acquire(SESSION, "bad holder!", POLICY)), "SCHEMA_INVALID");
});

void test("E5: the receipt of a wedge reap round-trips through the store, and a receipt of another session or garbage is refused", () => {
  const w = world();
  const receipt = issueReapReceipt({
    sessionId: SESSION,
    holder: "driver-a",
    previousToken: 1,
    fencedToken: 2,
    lastHeartbeatAt: new Date(w.now).toISOString(),
    overdueMs: 70_000,
    stateBefore: "active",
    reapedAt: new Date(w.now + 70_000).toISOString(),
  });
  assert.equal(w.store().readReap(SESSION), null);
  w.store().writeReap(receipt);
  assert.deepEqual(w.store().readReap(SESSION), receipt);
  assert.equal(statSync(join(w.leasesDir, `${SESSION}.reap.json`)).mode & 0o777, 0o600);
  writeFileSync(join(w.leasesDir, `${OTHER_SESSION}.reap.json`), JSON.stringify(receipt));
  assert.equal(codeOf(() => w.store().readReap(OTHER_SESSION)), "LEASE_STORE_FAILED");
  writeFileSync(join(w.leasesDir, `${SESSION}.reap.json`), "garbage");
  assert.equal(codeOf(() => w.store().readReap(SESSION)), "LEASE_STORE_FAILED");
});

void test("E5: list reports every readable record and none that is absent", () => {
  const w = world();
  assert.deepEqual(w.store().list(), { states: [], unreadable: [], truncated: false });
  w.store().acquire(SESSION, "driver-a", POLICY);
  w.store().acquire(OTHER_SESSION, "driver-b", POLICY);
  const listing = w.store().list();
  assert.deepEqual(listing.states.map((state) => state.sessionId).sort(), [SESSION, OTHER_SESSION].sort());
  assert.deepEqual(listing.unreadable, []);
});

void test("E13: acquire above a floor issues a token greater than the floor and the counter, and the next acquire continues from it", () => {
  const w = world();
  const first = w.store().acquire(SESSION, "driver-a", POLICY);
  assert.equal(first.token, 1);
  w.store().release(SESSION, "driver-a", first.token);
  const raised = w.store().acquire(SESSION, "driver-b", POLICY, 7);
  assert.equal(raised.token, 8, "the token is above both the floor and the counter");
  assert.equal(w.store().read(SESSION)?.counter, 8, "the counter holds the issued token, so tokens stay strictly increasing");
  w.store().release(SESSION, "driver-b", raised.token);
  assert.equal(w.store().acquire(SESSION, "driver-c", POLICY, 3).token, 9, "a floor below the counter changes nothing");
  assert.equal(codeOf(() => w.store().acquire(OTHER_SESSION, "driver-a", POLICY, Number.NaN)), "LEASE_STORE_FAILED", "a floor that is not an integer is refused, never issued");
});

void test("FF-L-1: acquire over a fenced lease is SESSION_FENCED for the fenced holder, any other holder and after the ttl; it changes nothing", () => {
  const w = world();
  const store = w.store();
  store.acquire(SESSION, "driver-a", POLICY);
  store.fence(SESSION);
  const before = readFileSync(join(w.leasesDir, `${SESSION}.lease.json`), "utf8");
  assert.equal(codeOf(() => store.acquire(SESSION, "driver-a", POLICY)), "SESSION_FENCED", "the fenced driver cannot take its way back in");
  assert.equal(codeOf(() => store.acquire(SESSION, "driver-b", POLICY)), "SESSION_FENCED");
  w.now += 3_600_000;
  assert.equal(codeOf(() => store.acquire(SESSION, "driver-b", POLICY)), "SESSION_FENCED", "the ttl does not end a fence");
  assert.equal(readFileSync(join(w.leasesDir, `${SESSION}.lease.json`), "utf8"), before, "the record is untouched");
  assert.equal(codeOf(() => { store.check(SESSION, undefined); }), "SESSION_FENCED", "and the session is still fenced");
  store.end(SESSION);
  assert.equal(store.acquire(SESSION, "driver-b", POLICY).token, 3, "once the session's life ended the next token is issued");
});

void test("FF-L-6: a backward wall-clock step does not extend a dead driver's lease", () => {
  const w = world();
  const store = w.monotonicStore();
  const grant = store.acquire(SESSION, "driver-a", POLICY);
  w.now -= 3_600_000;
  w.mono += 20_000;
  assert.equal(codeOf(() => { store.check(SESSION, grant.token); }), undefined, "20 s of monotonic time is inside the 30 s ttl");
  w.mono += 11_000;
  assert.equal(codeOf(() => { store.check(SESSION, grant.token); }), "LEASE_STALE_TOKEN", "31 s of monotonic time expired the lease");
  assert.equal(codeOf(() => store.renew(SESSION, "driver-a", grant.token, POLICY)), "LEASE_STALE_TOKEN");
  assert.equal(store.acquire(SESSION, "driver-b", POLICY).token, grant.token + 1, "and the session is free for the next driver");
});

void test("FF-L-6: a forward wall-clock step does not expire a live lease, and a heartbeat re-stamps the monotonic clock", () => {
  const w = world();
  const store = w.monotonicStore();
  const grant = store.acquire(SESSION, "driver-a", POLICY);
  // The step stays inside the lease's maximum life (FF-L-5, four hours by default): the bound is measured from the wall-stamped
  // acquire, so a step past it ends the lease at its next heartbeat by that bound, which is not what this test pins.
  w.now += 3_600_000;
  w.mono += 20_000;
  assert.equal(codeOf(() => { store.check(SESSION, grant.token); }), undefined, "an hour on the wall clock is 20 s on the monotonic one");
  const renewed = store.renew(SESSION, "driver-a", grant.token, POLICY);
  assert.equal(renewed.token, grant.token);
  w.mono += 20_000;
  assert.equal(codeOf(() => { store.check(SESSION, grant.token); }), undefined, "the heartbeat at 20 s keeps the lease live at 40 s");
  assert.equal(codeOf(() => store.acquire(SESSION, "driver-b", POLICY)), "LEASE_HELD");
  assert.equal(store.read(SESSION)?.lease?.monotonic?.heartbeatMs, 1_020_000, "the stamp is the heartbeat's reading");
  w.mono += 11_000;
  assert.equal(codeOf(() => { store.check(SESSION, grant.token); }), "LEASE_STALE_TOKEN");
});

void test("FF-L-6: a lease stamped under another boot, and a record with no stamp, are judged on the wall clock", () => {
  const w = world();
  const grant = w.monotonicStore("boot-1").acquire(SESSION, "driver-a", POLICY);
  const rebooted = w.monotonicStore("boot-2");
  w.mono = 5;
  w.now += 20_000;
  assert.equal(codeOf(() => { rebooted.check(SESSION, grant.token); }), undefined, "20 s of wall time is inside the ttl");
  w.now += 11_000;
  assert.equal(codeOf(() => { rebooted.check(SESSION, grant.token); }), "LEASE_STALE_TOKEN", "31 s of wall time expired it, whatever the new boot's reading");

  const legacy = world();
  const unstamped = legacy.store().acquire(SESSION, "driver-a", POLICY);
  assert.equal(legacy.store().read(SESSION)?.lease?.monotonic, undefined, "a store with no source writes no stamp");
  legacy.mono += 1_000_000;
  assert.equal(codeOf(() => { legacy.monotonicStore().check(SESSION, unstamped.token); }), undefined, "an old record is read and judged on the wall clock");
});

void test("FF-L-6: a malformed monotonic stamp is LEASE_STORE_FAILED, not a silent wall-clock lease", () => {
  const w = world();
  w.monotonicStore().acquire(SESSION, "driver-a", POLICY);
  const file = join(w.leasesDir, `${SESSION}.lease.json`);
  const record = JSON.parse(readFileSync(file, "utf8")) as { lease: { monotonic: unknown } };
  for (const bad of [{ bootId: "boot-1", heartbeatMs: -1 }, { bootId: "boot 1", heartbeatMs: 1 }, { bootId: "boot-1" }, "boot-1"]) {
    record.lease.monotonic = bad;
    writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
    assert.equal(codeOf(() => w.store().read(SESSION)), "LEASE_STORE_FAILED", JSON.stringify(bad));
  }
});

void test("FF-L-10: a record that is not a regular file at mode 0600 is refused LEASE_STORE_FAILED", () => {
  const w = world();
  w.store().acquire(SESSION, "driver-a", POLICY);
  const file = join(w.leasesDir, `${SESSION}.lease.json`);
  chmodSync(file, 0o644);
  assert.equal(codeOf(() => { w.store().check(SESSION, undefined); }), "LEASE_STORE_FAILED");
  assert.equal(codeOf(() => w.store().read(SESSION)), "LEASE_STORE_FAILED");
  chmodSync(file, 0o600);
  assert.equal(codeOf(() => { w.store().check(SESSION, undefined); }), "LEASE_HELD", "restored, the record reads again");
});

void test("FF-L-10: recover quarantines an unreadable record and restarts the counter above every token it could have held", () => {
  const w = world();
  const first = w.store().acquire(SESSION, "driver-a", POLICY);
  const file = join(w.leasesDir, `${SESSION}.lease.json`);
  assert.deepEqual(w.store().recover(SESSION), { recovered: false }, "a readable record is left alone");
  assert.equal(w.store().read(SESSION)?.lease?.token, first.token);

  writeFileSync(file, "{ truncated");
  assert.equal(codeOf(() => { w.store().check(SESSION, first.token); }), "LEASE_STORE_FAILED");
  const recovery = w.store().recover(SESSION);
  assert.equal(recovery.recovered, true);
  assert.equal(recovery.counterFloor, w.now);
  assert.equal(recovery.quarantinedAs, `${SESSION}.lease.quarantine-${String(w.now)}`);
  assert.equal(readFileSync(join(w.leasesDir, recovery.quarantinedAs ?? ""), "utf8"), "{ truncated", "the damaged record is kept, never read again");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const state = w.store().read(SESSION);
  assert.equal(state?.lease, null, "no lease survives the damage");
  assert.equal(state.counter, w.now);
  assert.equal(codeOf(() => { w.store().check(SESSION, first.token); }), "LEASE_STALE_TOKEN", "the old driver's token is stale");
  const next = w.store().acquire(SESSION, "driver-b", POLICY);
  assert.ok(next.token > first.token, "a token is never issued twice");
  assert.deepEqual(w.store().list().unreadable, [], "the quarantined file is not a lease record");
});

void test("FF-L-10: recover moves aside a directory at the record path", () => {
  const w = world();
  w.store().acquire(SESSION, "driver-a", POLICY);
  const file = join(w.leasesDir, `${SESSION}.lease.json`);
  rmSync(file);
  mkdirSync(file, { mode: 0o700 });

  const recovery = w.store().recover(SESSION);
  assert.equal(recovery.recovered, true);
  assert.ok(statSync(join(w.leasesDir, recovery.quarantinedAs ?? "")).isDirectory(), "the directory is kept aside");
  assert.equal(w.store().read(SESSION)?.counter, w.now);
});

void test("FF-L-10: recover does not repair a lease directory that is not private", () => {
  const w = world();
  w.store().acquire(SESSION, "driver-a", POLICY);
  writeFileSync(join(w.leasesDir, `${SESSION}.lease.json`), "garbage");
  chmodSync(w.leasesDir, 0o755);
  assert.equal(codeOf(() => w.store().recover(SESSION)), "LEASE_STORE_FAILED");
});

void test("FF-L-9: every reap keeps its own receipt file beside the latest one", () => {
  const w = world();
  const receipt = (fencedToken: number): ReturnType<typeof issueReapReceipt> =>
    issueReapReceipt({
      sessionId: SESSION,
      holder: "driver-a",
      previousToken: fencedToken - 1,
      fencedToken,
      lastHeartbeatAt: "2026-12-01T00:00:00.000Z",
      overdueMs: 70_000,
      stateBefore: "error",
      reapedAt: "2026-12-01T00:01:10.000Z",
    });
  const first = receipt(2);
  const second = receipt(4);
  w.store().journalReap(first);
  assert.equal(w.store().readReap(SESSION), null, "a journalled reap is not yet the latest receipt");
  w.store().writeReap(first);
  w.store().writeReap(second);
  assert.equal(w.store().readReap(SESSION)?.digest, second.digest);
  assert.equal(readFileSync(join(w.leasesDir, `${SESSION}.reap-2-${first.digest}.json`), "utf8").includes(first.digest), true, "the earlier receipt survives the later reap");
  assert.equal(readFileSync(join(w.leasesDir, `${SESSION}.reap-4-${second.digest}.json`), "utf8").includes(second.digest), true);
});

void test("FF-L-9: a retried reap of the same fence keeps the earlier journal", () => {
  const w = world();
  const attempt = (reapedAt: string): ReapReceipt =>
    issueReapReceipt({
      sessionId: SESSION,
      holder: "driver-a",
      previousToken: 1,
      fencedToken: 2,
      lastHeartbeatAt: "2026-12-01T00:00:00.000Z",
      overdueMs: 70_000,
      stateBefore: "error",
      reapedAt,
    });
  const first = attempt("2026-12-01T00:01:10.000Z");
  const retry = attempt("2026-12-01T00:01:40.000Z");
  w.store().journalReap(first);
  w.store().journalReap(retry);
  assert.equal(readFileSync(join(w.leasesDir, `${SESSION}.reap-2-${first.digest}.json`), "utf8").includes(first.digest), true, "the first attempt's journal survives the retry");
  assert.equal(readFileSync(join(w.leasesDir, `${SESSION}.reap-2-${retry.digest}.json`), "utf8").includes(retry.digest), true);
});

void test("FF-L-10: a record edited without the daemon's key is refused, and recover restarts the counter above it", () => {
  const w = world();
  const store = w.store();
  const first = store.acquire(SESSION, "driver-a", POLICY);
  store.release(SESSION, "driver-a", first.token);
  const file = join(w.leasesDir, `${SESSION}.lease.json`);
  const sealed = JSON.parse(readFileSync(file, "utf8")) as { counter: number; mac: string };
  assert.match(sealed.mac, /^[0-9a-f]{128}$/);
  // A same-user edit that lowers the counter of a released record would issue token 1 a second time. The edited record is still
  // well formed, so only the seal refuses it.
  writeFileSync(file, `${JSON.stringify({ ...sealed, counter: 0 }, null, 2)}\n`, { mode: 0o600 });
  assert.equal(codeOf(() => w.store().read(SESSION)), "LEASE_STORE_FAILED");
  assert.equal(codeOf(() => w.store().acquire(SESSION, "driver-b", POLICY)), "LEASE_STORE_FAILED", "no token is issued from an edited record");
  // The seal of another record is not this record's seal.
  w.store().acquire(OTHER_SESSION, "driver-a", POLICY);
  const donor = JSON.parse(readFileSync(join(w.leasesDir, `${OTHER_SESSION}.lease.json`), "utf8")) as { mac: string };
  writeFileSync(file, `${JSON.stringify({ ...sealed, mac: donor.mac }, null, 2)}\n`, { mode: 0o600 });
  assert.equal(codeOf(() => w.store().read(SESSION)), "LEASE_STORE_FAILED");
  // Recovery quarantines the record and restarts the counter at a floor above every token it held.
  const recovery = w.store().recover(SESSION);
  assert.equal(recovery.recovered, true);
  assert.ok((recovery.counterFloor ?? 0) > first.token);
  assert.equal(w.store().read(SESSION)?.lease, null);
  assert.ok(w.store().acquire(SESSION, "driver-b", POLICY).token > first.token, "a token is never issued twice");
});

void test("FF-L-10: a record with its seal removed is refused, and sealLegacy seals the records of an older store once", () => {
  const w = world();
  const grant = w.store().acquire(SESSION, "driver-a", POLICY);
  const file = join(w.leasesDir, `${SESSION}.lease.json`);
  const unsealed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  delete unsealed["mac"];
  writeFileSync(file, `${JSON.stringify(unsealed, null, 2)}\n`, { mode: 0o600 });
  assert.equal(codeOf(() => w.store().read(SESSION)), "LEASE_STORE_FAILED", "a stripped seal is not trusted on a read");
  assert.equal(w.store().sealLegacy(), 1, "the daemon seals the record of an older store at start");
  assert.equal(w.store().sealLegacy(), 0, "nothing is left to seal");
  const state = w.store().read(SESSION);
  assert.ok(state);
  assert.equal(state.counter, grant.token);
  assert.equal(state.lease?.holder, "driver-a");
  assert.equal(codeOf(() => { w.store().check(SESSION, grant.token); }), undefined);
  // A later start does not repeat the upgrade: a record that lacks a seal from then on stays refused.
  writeFileSync(file, `${JSON.stringify(unsealed, null, 2)}\n`, { mode: 0o600 });
  assert.equal(w.store().sealLegacy(), 0);
  assert.equal(codeOf(() => w.store().read(SESSION)), "LEASE_STORE_FAILED");
});

void test("FF-L-10: sealLegacy leaves a record that cannot be parsed for the doctor and recover", () => {
  const w = world();
  w.store().acquire(SESSION, "driver-a", POLICY);
  writeFileSync(join(w.leasesDir, `${SESSION}.lease.json`), "{ truncated", { mode: 0o600 });
  assert.equal(w.store().sealLegacy(), 0);
  assert.deepEqual(w.store().list().unreadable, [SESSION]);
});
