// Aggregate admission ledger tests (Phase 18, MULTI-06, C7). The ledger is synchronous and performs no I/O: the recorded ids are an
// injected list, so every case runs in-process with no store, socket or driver.

import { test } from "node:test";
import assert from "node:assert/strict";
import { ERROR_CATALOGUE, RealmError } from "../../src/core/errors.js";
import { AdmissionLedger } from "../../src/daemon/admission.js";

function ledgerOf(maxSessions: number, recorded: readonly string[] = []): AdmissionLedger {
  return new AdmissionLedger({ maxSessions, recordedIds: () => recorded });
}

function refusedWith(code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof RealmError && error.code === code;
}

void test("a third distinct reservation in one synchronous turn is refused with POLICY_DENIED naming the counts and the count stays 2 (MULTI-06)", () => {
  const ledger = ledgerOf(2);
  ledger.reserve("p-a");
  ledger.reserve("p-b");
  let refused: unknown;
  try {
    ledger.reserve("p-c");
  } catch (error) {
    refused = error;
  }
  assert.ok(refused instanceof RealmError, String(refused));
  assert.equal(refused.code, "POLICY_DENIED");
  assert.equal(refused.retryable, false);
  assert.equal(refused.reason, ERROR_CATALOGUE.POLICY_DENIED.reason);
  assert.equal(refused.message, `${ERROR_CATALOGUE.POLICY_DENIED.reason} (2 of 2 sandboxes active)`);
  assert.equal("detail" in refused ? refused.detail : undefined, "(2 of 2 sandboxes active)");
  assert.equal(ledger.committedCount(), 2);
  assert.equal(ledger.isCommitted("p-c"), false);
  // Re-reserving an already committed id at the bound is still a no-op admit.
  ledger.reserve("p-a");
  assert.equal(ledger.committedCount(), 2);
});

void test("reserve is synchronous: it returns undefined, never a promise (MULTI-06)", () => {
  const ledger = ledgerOf(2);
  const reserveFn: (id: string) => unknown = ledger.reserve.bind(ledger);
  const returned = reserveFn("p-a");
  assert.equal(returned, undefined);
  assert.equal(ledger.committedCount(), 1);
});

void test("reserving an id already reserved returns without increasing the count (MULTI-06)", () => {
  const ledger = ledgerOf(2);
  ledger.reserve("p-a");
  ledger.reserve("p-a");
  assert.equal(ledger.committedCount(), 1);
  ledger.reserve("p-b");
  assert.equal(ledger.committedCount(), 2);
});

void test("a recorded id counts once, and a reservation of the same id does not take a second slot (MULTI-06)", () => {
  const ledger = ledgerOf(2, ["p-a", "p-a"]);
  assert.equal(ledger.committedCount(), 1);
  ledger.reserve("p-a");
  assert.equal(ledger.committedCount(), 1);
  ledger.reserve("p-b");
  assert.equal(ledger.committedCount(), 2);
  assert.throws(() => { ledger.reserve("p-c"); }, refusedWith("POLICY_DENIED"));
});

void test("the recorded ids are read at every call, so a record written after construction is counted (MULTI-06)", () => {
  const recorded: string[] = [];
  const ledger = new AdmissionLedger({ maxSessions: 2, recordedIds: () => recorded });
  recorded.push("p-x");
  ledger.reserve("p-a");
  assert.equal(ledger.committedCount(), 2);
  assert.throws(() => { ledger.reserve("p-b"); }, refusedWith("POLICY_DENIED"));
});

void test("a failed removal keeps the id committed and the slot held (MULTI-06)", () => {
  const ledger = ledgerOf(2);
  ledger.reserve("p-a");
  ledger.reserve("p-b");
  ledger.markUnproven("p-a");
  assert.equal(ledger.isCommitted("p-a"), true);
  assert.equal(ledger.committedCount(), 2);
  assert.throws(() => { ledger.reserve("p-c"); }, refusedWith("POLICY_DENIED"));
});

void test("release after markUnproven frees the slot and a new reservation succeeds (MULTI-06)", () => {
  const ledger = ledgerOf(2);
  ledger.reserve("p-a");
  ledger.reserve("p-b");
  ledger.markUnproven("p-a");
  ledger.release("p-a");
  assert.equal(ledger.isCommitted("p-a"), false);
  assert.equal(ledger.committedCount(), 1);
  ledger.reserve("p-c");
  assert.equal(ledger.committedCount(), 2);
});

void test("markUnproven on an id already unproven is a no-op: one release frees the slot (MULTI-06, W7)", () => {
  const ledger = ledgerOf(2);
  ledger.reserve("p-a");
  ledger.markUnproven("p-a");
  ledger.markUnproven("p-a");
  assert.equal(ledger.committedCount(), 1);
  ledger.reserve("p-b");
  assert.throws(() => { ledger.reserve("p-c"); }, refusedWith("POLICY_DENIED"));
  ledger.release("p-a");
  assert.equal(ledger.committedCount(), 1);
  ledger.reserve("p-c");
  assert.equal(ledger.committedCount(), 2);
});

void test("release of a reservation with no container created frees the slot (MULTI-06)", () => {
  const ledger = ledgerOf(1);
  ledger.reserve("p-a");
  ledger.release("p-a");
  assert.equal(ledger.committedCount(), 0);
  ledger.reserve("p-b");
  assert.equal(ledger.isCommitted("p-b"), true);
});

void test("isCommitted reports recorded, reserved and unproven ids and no others (MULTI-06)", () => {
  const ledger = ledgerOf(3, ["p-rec"]);
  ledger.reserve("p-res");
  ledger.reserve("p-unp");
  ledger.markUnproven("p-unp");
  assert.equal(ledger.isCommitted("p-rec"), true);
  assert.equal(ledger.isCommitted("p-res"), true);
  assert.equal(ledger.isCommitted("p-unp"), true);
  assert.equal(ledger.isCommitted("p-none"), false);
  assert.equal(ledger.committedCount(), 3);
});

void test("a maxSessions that is not a positive integer throws SCHEMA_INVALID, and 1 is accepted (MULTI-06)", () => {
  for (const maxSessions of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => ledgerOf(maxSessions), refusedWith("SCHEMA_INVALID"));
  }
  assert.doesNotThrow(() => ledgerOf(1));
});

void test("reservedCount counts an in-flight reservation and is zero after every release (MULTI-06)", () => {
  const ledger = ledgerOf(2);
  assert.equal(ledger.reservedCount(), 0);
  ledger.reserve("p-a");
  ledger.reserve("p-b");
  assert.equal(ledger.reservedCount(), 2);
  ledger.markUnproven("p-a");
  assert.equal(ledger.reservedCount(), 1, "a session whose removal is unproven leaves the reserved set");
  ledger.release("p-a");
  ledger.release("p-b");
  assert.equal(ledger.reservedCount(), 0);
});

void test("E7: at the bound a distinct id first asks evictWarm to free a slot, and is admitted when one is freed; the bound itself never changes", () => {
  const recorded = ["p-a", "w-warm-1", "w-warm-2"];
  const asked: string[] = [];
  const ledger = new AdmissionLedger({
    maxSessions: 3,
    recordedIds: () => recorded,
    evictWarm: (claimant) => {
      asked.push(claimant);
      const index = recorded.findIndex((id) => id.startsWith("w-warm"));
      if (index === -1) {
        return false;
      }
      recorded.splice(index, 1);
      return true;
    },
  });
  assert.equal(ledger.committedCount(), 3);
  ledger.reserve("p-b");
  assert.deepEqual(asked, ["p-b"]);
  assert.equal(ledger.committedCount(), 3, "one warm slot out, one bound session in: still the bound");
  ledger.reserve("p-c");
  assert.equal(ledger.committedCount(), 3);
  // No slot left to free: the request is refused for capacity, as before.
  assert.throws(() => {
    ledger.reserve("p-d");
  }, refusedWith("POLICY_DENIED"));
  assert.deepEqual(asked, ["p-b", "p-c", "p-d"]);
  assert.equal(ledger.committedCount(), 3);
});

void test("E7: evictWarm is not asked below the bound, nor for an id that is already committed", () => {
  const asked: string[] = [];
  const ledger = new AdmissionLedger({
    maxSessions: 2,
    recordedIds: () => ["p-a"],
    evictWarm: (claimant) => {
      asked.push(claimant);
      return true;
    },
  });
  ledger.reserve("p-b");
  ledger.reserve("p-a");
  ledger.reserve("p-b");
  assert.deepEqual(asked, []);
});

void test("E7: an evictWarm that reports a slot freed without freeing one does not loop: the request is refused", () => {
  const ledger = new AdmissionLedger({ maxSessions: 1, recordedIds: () => ["p-a"], evictWarm: () => true });
  assert.throws(() => {
    ledger.reserve("p-b");
  }, refusedWith("POLICY_DENIED"));
});
