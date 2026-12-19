import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import { issueReapReceipt } from "../../src/core/lease-contract.js";
import type { LeasePolicy } from "../../src/contract/validate.js";
import { LeaseStore } from "../../src/session/lease.js";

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
  readonly clock: () => Date;
  // A store over the same state directory and clock: what a restarted daemon builds.
  store(): LeaseStore;
}

function world(): World {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-lease-")));
  scratch.push(stateDir);
  const state = {
    stateDir,
    leasesDir: join(stateDir, "leases"),
    now: Date.parse("2026-12-01T00:00:00.000Z"),
    clock: (): Date => new Date(state.now),
    store: (): LeaseStore => new LeaseStore(stateDir, state.clock),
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

void test("E5: the same holder acquiring again while live renews its lease and keeps its token", () => {
  const w = world();
  const first = w.store().acquire(SESSION, "driver-a", POLICY);
  w.now += 5_000;
  const again = w.store().acquire(SESSION, "driver-a", POLICY);
  assert.equal(again.token, first.token);
  assert.equal(again.expiresAt, new Date(w.now + 30_000).toISOString());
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
