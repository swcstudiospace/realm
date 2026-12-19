import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LeasePolicy } from "../../src/contract/validate.js";
import { leaseCheck } from "../../src/doctor/lease-check.js";
import { LeaseStore } from "../../src/session/lease.js";

const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const POLICY: LeasePolicy = { mode: "enforce", ttlMs: 30_000, heartbeatMs: 10_000, wedgeAfterMs: 60_000 };
const SESSION = "p0123456789ab";
const OTHER = "pba9876543210";

const scratch: string[] = [];
after(() => {
  for (const dir of scratch) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface Layout {
  readonly stateDir: string;
  readonly policyPath: string;
}

function layout(policy: unknown = {}): Layout {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-lease-check-")));
  scratch.push(base);
  const policyPath = join(base, "policy.json");
  writeFileSync(policyPath, typeof policy === "string" ? policy : JSON.stringify(policy));
  return { stateDir: join(base, "state"), policyPath };
}

function storeAt(l: Layout, now: number): LeaseStore {
  return new LeaseStore(l.stateDir, () => new Date(now));
}

void test("E5: no lease record is a pass, whether the policy names leases or not, and with no policy path at all", () => {
  const l = layout();
  const result = leaseCheck({ stateDir: l.stateDir, policyPath: l.policyPath, now: () => T0 });
  assert.equal(result.id, "session-leases");
  assert.equal(result.status, "pass");
  assert.equal(result.fix, null);
  assert.match(result.detail, /enforce: 0 session\(s\)/);
  assert.equal(leaseCheck({ stateDir: l.stateDir, now: () => T0 }).status, "pass");
});

void test("E5: leases.mode off is a pass that says nothing is fenced, even over a damaged store", () => {
  const l = layout({ leases: { mode: "off" } });
  storeAt(l, T0).acquire(SESSION, "driver-a", POLICY);
  chmodSync(join(l.stateDir, "leases"), 0o755);
  const result = leaseCheck({ stateDir: l.stateDir, policyPath: l.policyPath, now: () => T0 });
  assert.equal(result.status, "pass");
  assert.match(result.detail, /off/);
});

void test("E5: held leases pass and are counted; an overdue or fenced lease is a warn naming the wedge detector", () => {
  const l = layout();
  storeAt(l, T0).acquire(SESSION, "driver-a", POLICY);
  const held = leaseCheck({ stateDir: l.stateDir, policyPath: l.policyPath, now: () => T0 + 1_000 });
  assert.equal(held.status, "pass");
  assert.match(held.detail, /1 session\(s\) with a lease record: 1 held, 0 fenced, 0 overdue/);

  const overdue = leaseCheck({ stateDir: l.stateDir, policyPath: l.policyPath, now: () => T0 + 61_000 });
  assert.equal(overdue.status, "warn");
  assert.match(overdue.detail, /0 held, 0 fenced, 1 overdue/);
  assert.match(overdue.fix ?? "", /wedge detector/);

  storeAt(l, T0).acquire(OTHER, "driver-b", POLICY);
  storeAt(l, T0).fence(OTHER);
  const fenced = leaseCheck({ stateDir: l.stateDir, policyPath: l.policyPath, now: () => T0 + 1_000 });
  assert.equal(fenced.status, "warn");
  assert.match(fenced.detail, /1 fenced/);
});

void test("E5: an unreadable record is a fail with a fix, and the store failure of a widened directory is too", () => {
  const damaged = layout();
  storeAt(damaged, T0).acquire(SESSION, "driver-a", POLICY);
  writeFileSync(join(damaged.stateDir, "leases", `${SESSION}.lease.json`), "{ corrupt");
  const record = leaseCheck({ stateDir: damaged.stateDir, policyPath: damaged.policyPath, now: () => T0 });
  assert.equal(record.status, "fail");
  assert.match(record.detail, /1 lease record\(s\) cannot be read/);
  assert.match(record.fix ?? "", /fencing counter/);

  const widened = layout();
  storeAt(widened, T0).acquire(SESSION, "driver-a", POLICY);
  chmodSync(join(widened.stateDir, "leases"), 0o755);
  const directory = leaseCheck({ stateDir: widened.stateDir, policyPath: widened.policyPath, now: () => T0 });
  assert.equal(directory.status, "fail");
  assert.match(directory.detail, /LEASE_STORE_FAILED/);
  assert.match(directory.fix ?? "", /mode 700/);
});

void test("E5: a policy that does not load is a warn that defers to the policy-file item", () => {
  for (const policy of ["not json", { leases: { ttlMs: 5000 } }, { leases: { unknown: true } }]) {
    const l = layout(policy);
    const result = leaseCheck({ stateDir: l.stateDir, policyPath: l.policyPath, now: () => T0 });
    assert.equal(result.status, "warn", JSON.stringify(policy));
    assert.match(result.detail, /policy file did not load/);
  }
});

void test("E5: no detail or fix carries a path, a session id, a holder or a token", () => {
  const l = layout();
  storeAt(l, T0).acquire(SESSION, "driver-secret-name", POLICY);
  storeAt(l, T0).acquire(OTHER, "driver-b", POLICY);
  storeAt(l, T0).fence(OTHER);
  writeFileSync(join(l.stateDir, "leases", `${OTHER}.lease.json`), "{ corrupt");
  const results = [
    leaseCheck({ stateDir: l.stateDir, policyPath: l.policyPath, now: () => T0 + 61_000 }),
    leaseCheck({ stateDir: l.stateDir, policyPath: join(l.stateDir, "missing-policy-dir", "policy.json"), now: () => T0 }),
  ];
  for (const result of results) {
    const text = `${result.detail}\n${result.fix ?? ""}`;
    assert.equal(text.includes("/"), false, text);
    for (const secret of [SESSION, OTHER, "driver-secret-name", l.stateDir]) {
      assert.equal(text.includes(secret), false, text);
    }
  }
});
