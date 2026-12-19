// The issuance register of binding receipts (FF-R-11): a receipt's age is the issuer's monotonic reading, a record the daemon
// did not seal is no record, and the register stays bounded.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MonotonicSource } from "../../src/session/lease.js";
import { ReceiptRegister } from "../../src/session/receipt-register.js";
import { stateSealerOver } from "../../src/session/state-seal.js";

const SESSION = "p0123456789ab";
const OTHER_SESSION = "pba9876543210";
const T0 = Date.parse("2026-12-19T00:00:00.000Z");

const scratch: string[] = [];
after(() => {
  for (const dir of scratch) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface World {
  readonly stateDir: string;
  wall: number;
  mono: number;
  register(bootId?: string): ReceiptRegister;
}

function world(): World {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "realm-receipts-")));
  scratch.push(stateDir);
  const state: World = {
    stateDir,
    wall: T0,
    mono: 5_000_000,
    register: (bootId = "boot-1") => {
      const source: MonotonicSource = { bootId, nowMs: () => state.mono };
      return new ReceiptRegister(stateDir, () => new Date(state.wall), source, stateSealerOver(stateDir));
    },
  };
  return state;
}

function digestOf(n: number): string {
  return n.toString(16).padStart(64, "0");
}

function receiptOf(w: World, n: number, ttlSeconds = 900, sessionId = SESSION): { sessionId: string; digest: string; issuedAt: string; ttlSeconds: number } {
  return { sessionId, digest: digestOf(n), issuedAt: new Date(w.wall).toISOString(), ttlSeconds };
}

function recordFile(w: World, n: number, sessionId = SESSION): string {
  return join(w.stateDir, "receipts", sessionId, `${digestOf(n)}.json`);
}

void test("FF-R-11: a recorded receipt reads back with the time since issuance on the monotonic clock, whatever the wall clock does", () => {
  const w = world();
  w.register().record(receiptOf(w, 1));
  w.mono += 120_000;
  w.wall -= 3_600_000;
  const reading = w.register().reading(SESSION, digestOf(1));
  assert.equal(reading.registered, true);
  assert.equal(reading.registered && reading.elapsedMs, 120_000);
  assert.equal(w.register().lookupFor(SESSION)(digestOf(1)).registered, true);
});

void test("FF-R-11: a digest with no record, or recorded for another session, is not registered", () => {
  const w = world();
  w.register().record(receiptOf(w, 1));
  assert.equal(w.register().reading(SESSION, digestOf(2)).registered, false);
  assert.equal(w.register().reading(OTHER_SESSION, digestOf(1)).registered, false);
  assert.equal(w.register().reading("not a session", digestOf(1)).registered, false);
  assert.equal(w.register().reading(SESSION, "short").registered, false);
});

void test("FF-R-11: a record made in another boot is registered with no monotonic reading", () => {
  const w = world();
  w.register("boot-1").record(receiptOf(w, 1));
  const reading = w.register("boot-2").reading(SESSION, digestOf(1));
  assert.equal(reading.registered, true);
  assert.equal(reading.registered && reading.elapsedMs, undefined);
});

void test("FF-R-11: a record edited without the daemon's key, or that is not private, is not registered", () => {
  const w = world();
  w.register().record(receiptOf(w, 1));
  const file = recordFile(w, 1);
  const original = readFileSync(file, "utf8");
  w.mono += 600_000;
  // Rewinding the stamp to make the receipt look fresh breaks the seal.
  const rewound = (JSON.parse(original) as { monotonicMs: number }).monotonicMs + 600_000;
  writeFileSync(file, original.replace(/"monotonicMs": \d+/, `"monotonicMs": ${String(rewound)}`), { mode: 0o600 });
  assert.equal(w.register().reading(SESSION, digestOf(1)).registered, false, "the seal no longer holds");
  writeFileSync(file, original, { mode: 0o600 });
  assert.equal(w.register().reading(SESSION, digestOf(1)).registered, true, "the original reads again");
  chmodSync(file, 0o644);
  assert.equal(w.register().reading(SESSION, digestOf(1)).registered, false, "a record another user could write is refused");
  chmodSync(file, 0o600);
  writeFileSync(file, "{ truncated", { mode: 0o600 });
  assert.equal(w.register().reading(SESSION, digestOf(1)).registered, false, "a truncated record");
});

void test("FF-R-11: issuing prunes the records past their retention and keeps the register bounded", () => {
  const w = world();
  const register = w.register();
  register.record(receiptOf(w, 1, 30));
  register.record(receiptOf(w, 2, 30, OTHER_SESSION));
  // Past the ttl and the largest leeway of the short-lived receipts: the next issuance drops both, in every session.
  w.mono += (30 + 300) * 1000;
  w.wall += (30 + 300) * 1000;
  register.record(receiptOf(w, 3));
  assert.deepEqual(readdirSync(join(w.stateDir, "receipts", SESSION)), [`${digestOf(3)}.json`]);
  assert.equal(readdirSync(join(w.stateDir, "receipts", OTHER_SESSION)).length, 0);
  // A session's records are capped: the oldest go first.
  for (let n = 10; n < 10 + 80; n += 1) {
    w.mono += 1000;
    w.wall += 1000;
    register.record(receiptOf(w, n));
  }
  const kept = readdirSync(join(w.stateDir, "receipts", SESSION));
  assert.equal(kept.length, 64);
  assert.equal(register.reading(SESSION, digestOf(10)).registered, false, "the oldest record was dropped");
  assert.equal(register.reading(SESSION, digestOf(89)).registered, true, "the newest is kept");
});

void test("FF-R-11: a register that cannot be written refuses the issuance with an error, not a silent skip", () => {
  const w = world();
  w.register().record(receiptOf(w, 1));
  chmodSync(join(w.stateDir, "receipts"), 0o755);
  assert.throws(() => { w.register().record(receiptOf(w, 2)); });
});
