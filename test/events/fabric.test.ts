import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { issueBindingReceipt } from "../../src/core/binding-receipt.js";
import { createEventFabric, emitReapCompleted, emitReceiptIssued, emitReceiptVerdict } from "../../src/events/fabric.js";
import { SPOOL_FILE, eventsDirOf, readSpool } from "../../src/events/spool.js";
import { TEST_INSTANCE, TEST_SIGNER } from "../support/receipt-keys.js";

const NOW = "2026-12-19T10:00:00.000Z";
const WORKSPACE = "/workspace/example-project";

function stateDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "realm-fabric-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

void test("fabric: events are written under <stateDir>/events and counted", (t) => {
  const dir = stateDir(t);
  let emitted = 0;
  let dropped = 0;
  const fabric = createEventFabric({
    stateDir: dir,
    clock: () => new Date(NOW),
    counters: {
      recordEventEmitted: () => {
        emitted += 1;
      },
      recordEventDropped: () => {
        dropped += 1;
      },
    },
  });
  t.after(() => {
    fabric.close();
  });
  fabric.emit({ name: "realm.reconcile.completed", sessionId: "session-1", payload: { checked: 3 } });
  assert.equal(existsSync(join(dir, "events", SPOOL_FILE)), true);
  const events = readSpool(eventsDirOf(dir)).events;
  assert.equal(events.length, 1);
  assert.equal(events[0]?.name, "realm.reconcile.completed");
  assert.equal(events[0].sessionId, "session-1");
  assert.equal(events[0].ts, NOW);
  assert.equal(emitted, 1);
  assert.equal(dropped, 0);
});

void test("emitReapCompleted: a daemon-scope event with counts only", (t) => {
  const dir = stateDir(t);
  const fabric = createEventFabric({ stateDir: dir, clock: () => new Date(NOW) });
  t.after(() => {
    fabric.close();
  });
  emitReapCompleted(fabric, { containersRemoved: 2, recordsDeleted: 1, adopted: 3 });
  const event = readSpool(eventsDirOf(dir)).events[0];
  assert.equal(event?.name, "realm.reap.completed");
  assert.equal(event.sessionId, "daemon");
  assert.deepEqual(event.payload, { containersRemoved: 2, recordsDeleted: 1, adopted: 3 });
  assert.equal("reapFailure" in event.payload, false);
});

void test("emitReapCompleted: the reap failure code is included only when given", (t) => {
  const dir = stateDir(t);
  const fabric = createEventFabric({ stateDir: dir, clock: () => new Date(NOW) });
  t.after(() => {
    fabric.close();
  });
  emitReapCompleted(fabric, { containersRemoved: 0, recordsDeleted: 0, adopted: 0, reapFailure: "OPENSHELL_GATEWAY_LOST" });
  const event = readSpool(eventsDirOf(dir)).events[0];
  assert.deepEqual(event?.payload, { containersRemoved: 0, recordsDeleted: 0, adopted: 0, reapFailure: "OPENSHELL_GATEWAY_LOST" });
});

void test("emitReceiptIssued: the receipt's digests and window under its own session, and no workspace path", (t) => {
  const dir = stateDir(t);
  const receipt = issueBindingReceipt({
    workspace: WORKSPACE,
    sessionId: "pc12306457de6",
    host: "muse-ssh",
    checks: [
      { id: "daemon-session-active", outcome: "pass" },
      { id: "designated-broker-live", outcome: "pass" },
    ],
    issuedAt: new Date("2026-12-18T00:00:00.000Z"),
    ttlSeconds: 600,
    instance: TEST_INSTANCE,
    signer: TEST_SIGNER,
  });
  const fabric = createEventFabric({ stateDir: dir, clock: () => new Date(NOW) });
  t.after(() => {
    fabric.close();
  });
  emitReceiptIssued(fabric, receipt);
  const event = readSpool(eventsDirOf(dir)).events[0];
  assert.equal(event?.name, "realm.binding.receipt.issued");
  assert.equal(event.sessionId, "pc12306457de6");
  assert.deepEqual(event.payload, {
    digest: receipt.digest,
    checksDigest: receipt.checksDigest,
    host: "muse-ssh",
    issuedAt: receipt.issuedAt,
    expiresAt: receipt.expiresAt,
    ttlSeconds: 600,
  });
  assert.equal(JSON.stringify(event).includes(WORKSPACE), false);
});

void test("emitReceiptVerdict: an accepted presentation is verified and a refused one is refused, with the reason and the join key", (t) => {
  const dir = stateDir(t);
  const fabric = createEventFabric({ stateDir: dir, clock: () => new Date(NOW) });
  t.after(() => {
    fabric.close();
  });
  const base = { sessionId: "pc12306457de6", correlationId: "corr-1", seam: "boundary" as const, digest: "a".repeat(64) };
  emitReceiptVerdict(fabric, { ...base, accepted: true, reason: "accepted" });
  emitReceiptVerdict(fabric, { ...base, accepted: false, reason: "unauthenticated", digest: null });
  const events = readSpool(eventsDirOf(dir)).events;
  assert.deepEqual(
    events.map((event) => [event.name, event.correlationId, event.payload]),
    [
      ["realm.binding.receipt.verified", "corr-1", { seam: "boundary", reason: "accepted", digest: "a".repeat(64) }],
      ["realm.binding.receipt.refused", "corr-1", { seam: "boundary", reason: "unauthenticated", digest: null }],
    ],
  );
});

void test("fabric: close releases the spool and a later emit reopens it and continues the sequence", (t) => {
  const dir = stateDir(t);
  const fabric = createEventFabric({ stateDir: dir, clock: () => new Date(NOW) });
  t.after(() => {
    fabric.close();
  });
  fabric.emit({ name: "realm.reap.completed", sessionId: "daemon", payload: {} });
  fabric.close();
  fabric.emit({ name: "realm.reap.completed", sessionId: "daemon", payload: {} });
  assert.deepEqual(readSpool(eventsDirOf(dir)).events.map((event) => event.seq), [1, 2]);
});

void test("fabric: an unusable events path drops the event without throwing and counts it", (t) => {
  const dir = stateDir(t);
  writeFileSync(join(dir, "events"), "occupied");
  let dropped = 0;
  const fabric = createEventFabric({
    stateDir: dir,
    clock: () => new Date(NOW),
    counters: {
      recordEventEmitted: () => undefined,
      recordEventDropped: () => {
        dropped += 1;
      },
    },
  });
  t.after(() => {
    fabric.close();
  });
  assert.doesNotThrow(() => {
    emitReapCompleted(fabric, { containersRemoved: 1, recordsDeleted: 0, adopted: 0 });
  });
  assert.equal(dropped, 1);
});

void test("fabric: spoolMaxBytes bounds the retained spool", (t) => {
  const dir = stateDir(t);
  const fabric = createEventFabric({ stateDir: dir, clock: () => new Date(NOW), spoolMaxBytes: 32_768 });
  t.after(() => {
    fabric.close();
  });
  for (let index = 0; index < 60; index += 1) {
    fabric.emit({ name: "realm.reap.completed", sessionId: "daemon", payload: { index, blob: "y".repeat(1500) } });
  }
  const seqs = readSpool(eventsDirOf(dir)).events.map((event) => event.seq);
  assert.ok(seqs.length > 0 && seqs.length < 60, "older events were rotated out");
  assert.equal(seqs[seqs.length - 1], 60);
});
